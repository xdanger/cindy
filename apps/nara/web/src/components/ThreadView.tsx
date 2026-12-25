import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { deriveThreadPlan } from '../agentPlan';
import { isTurnPermissionPolicyUnsupportedReason, localizeCodedError } from '../codedError';
import { isConfirmedStreamingState, resolveComposerActionButton } from '../composerState';
import { threadDraftSync } from '../draftSync';
import { useExecutorPresence } from '../executorPresence';
import type { FilePreviewTarget } from '../filePreview';
import { useI18n } from '../i18n';
import { isWebActionableInteraction } from '../interactionQuestionModel';
import { withdrawnQuestionStore } from '../withdrawnQuestionStore';
import { lazyView } from '../lazyView';
import {
  isPluginEngineProviderId,
  resolveSelectedModel,
  type ModelPickerSources,
} from '../modelPicker';
import { formatBackgroundToolWaitStatus } from '../backgroundToolWait';
import { formatModelRetryProgress, formatProviderGuidance } from '../modelRetry';
import { presentPendingSends, reconcilePendingSends } from '../pendingSends';
import { resolvePrAttentionTone } from '../prSignal';
import { requestPrFocus } from '../prFocus';
import { derivePrSignal } from '../prStatus';
import { useQueueMove } from '../queueMove';
import { resolveQueuePauseState, withoutHiddenQueueItems } from '../queuePauseState';
import { foldRelayRounds, isRelayFoldOpen, type RelayFoldRow } from '../relayFold';
import {
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  RIGHT_SIDEBAR_MIN_CHAT_WIDTH,
  RIGHT_SIDEBAR_MIN_WIDTH,
  clampRightSidebarWidth,
  computeNextRightSidebarWidthForKey,
} from '../responsive';
import {
  DEFAULT_COMPOSER_SEND_MODE,
  STEER_SHORTCUT,
  detectIsMac,
  formatShortcutForDisplay,
  formatShortcutForAria,
  matchesShortcut,
} from '../shortcuts';
import type { StartedTask } from '../startedTaskReceipt';
import { placeStartedTasks } from '../startedTasks';
import type { StreamingState } from '../streamingReconcile';
import { resolveTaskMoveFence } from '../taskMove';
import { makeThreadKey } from '../threadKey';
import { hasReviewableTurnChanges } from '../net/gitReview';
import { api } from '../api';
import {
  aggregateThreadFiles,
  type ThreadSidebarFilesResult,
} from '../threadSidebarFiles';
import {
  collectVisibleTokenStats,
  resolveCompactChannel,
  resolveContextPercent,
  resolveEffectiveContextWindow,
  resolveRightSidebarAttention,
  resolveThreadHarness,
} from '../threadSidebarUsage';
import {
  createRemoteDesktopHandoffTab,
  resolveRemoteDesktopHandoffScope,
  THREAD_CHAT_TAB_ID,
} from '../threadTabs';
import {
  buildTranscriptItems,
  collectGeneratedFilesByTurn,
  collectThreadGeneratedFiles,
  collectTrimmedPrefixGeneratedFiles,
  placeTurnChangeSets,
  type GeneratedFileEntry,
  type TranscriptItem,
} from '../transcriptModel';
import { buildTranscriptRows, forgetWorkMemory } from '../turnFold';
import type { RawMessage } from '../types';
import { placeUnsentRows, unsentTimelineRow, visibleUnsentInputs } from '../unsentInputs';
import { useAtMentions } from '../useAtMentions';
import { useSessionResourceCards } from '../useSessionResourceCards';
import { useSlashCommands } from '../useSlashCommands';
import { useThreadPrStatus } from '../useThreadPrStatus';
import { useTurnChangeSets } from '../useTurnChangeSets';
import { useAutoContinueWait } from './AutoContinueWaitLabel';
import {
  ImageLightbox,
  useComposerAttachments,
  type LightboxImageTarget,
} from './ComposerAttachments';
import { keepPlanChoice, useOutbox, type OutboxEntry } from '../outbox';
import { useVirtualKeyboardActive, type MarkdownComposerHandle } from './MarkdownComposer';
import type { MarkdownMediaContext } from './MarkdownProse';
import { McpAppCard } from './McpAppCard';
import { NaraHashLinkProvider, NaraLinkNavigationProvider } from './NaraLink';
import { permissionModeLabelKey } from './PermissionPicker';
import { RemoteDesktopPanelBoundary } from './RemoteDesktopPanelBoundary';
import { SelectionToolbar } from './SelectionToolbar';
import { SessionResourceCards } from './SessionResourceCards';
import { Spinner } from './Spinner';
import { KnownPrsProvider } from './PrMarks';
import { ThreadRightSidebar } from './ThreadRightSidebar';
import {
  useThreadModelContextLimit,
  type ThreadSidebarUsageInput,
} from './ThreadUsageSection';
import { useDismissableLayer } from './useDismissableLayer';
import { useFileDropZone } from './useFileDropZone';
import { useIdempotentSend } from './useIdempotentSend';
import { runnerRouteKind } from './deviceVisuals';
import { FeatureTabIcon } from './thread/FeatureTabIcon';
import { ChangesPane, FilesPane, workspaceToolsFor } from './workspace/WorkspacePanels';
import {
  hasAlternativeModelForError,
  isDifferentEngineRoute,
  useTurnPolicyFailedRoute,
} from './thread/errorModelRecovery';
import { ThreadComposerDock, ThreadInteractionDock } from './thread/ThreadComposerDock';
import { AgentNetUpgradeBanner, ThreadHeader } from './thread/ThreadHeader';
import { WorktreeRestoreNotice } from './thread/WorktreeRestoreNotice';
import { ThreadQueueItemMenu } from './thread/ThreadQueueStrip';
import { useMessageTools } from '../messageTools/useMessageTools';
import { SubagentPane } from '../subagents/SubagentPane';
import { ThreadNavLayer } from '../threadNav/ThreadNavLayer';
import { ThreadTranscriptPane } from './thread/ThreadTranscriptPane';
import { TranscriptItemRow } from './thread/TranscriptItemRow';
import {
  MAX_KEPT_FILE_TABS,
  NO_KNOWN_DEVICES,
  NO_PENDING_INTERACTIONS,
  featureTabLabel,
  isDesktopPlatform,
  type ThreadViewProps,
} from './thread/types';
import { useMessageDeepLink } from './thread/useMessageDeepLink';
import {
  beginScopedSendDispatch,
  endScopedSendDispatch,
  isScopedSendDispatchInFlight,
} from './thread/modelSwitchCoordinator';
import { useQueuedItemEditor } from './thread/useQueuedItemEditor';
import { useSafetyRefusalRecovery } from './thread/useSafetyRefusalRecovery';
import {
  usePendingSendsReconcile,
  useThreadDraftBridge,
} from './thread/useThreadDraftBridge';
import {
  useThreadModelSwitchQueue,
  type ModelSwitchSettleOutcome,
  type ModelSwitchSucceededMeta,
} from './thread/useThreadModelSwitchQueue';
import type { SafetyRefusalModelRoute } from '../safetyRefusalModel';
import { useBuddyConversationRead } from './thread/useBuddyConversationRead';
import {
  useScrollFollowTail,
  useThreadScrollPagination,
} from './thread/useThreadScrollPagination';
import { useThreadOutbox, useThreadOutboxActions } from './thread/useThreadOutbox';
import { usePromptHistory } from './thread/usePromptHistory';
import { useQueueHold } from './thread/useQueueHold';
import { parseSessionAction } from './thread/useSessionActions';
import { useSessionControls } from './thread/useSessionControls';
import { useThreadSubmit } from './thread/useThreadSubmit';
import {
  useThreadTabStrip,
  useThreadTranscriptHelpers,
} from './thread/useThreadTranscriptHelpers';

export type { StreamingState };
export { TranscriptItemRow };

type RemoteDesktopPaneLazyProps = Parameters<
  typeof import('./RemoteDesktopPane').RemoteDesktopPane
>[0] & {
  recoveryActive?: boolean;
};

const RemoteDesktopPane = lazyView(
  () => import('./RemoteDesktopPane'),
  (mod) => {
    const Pane = mod.RemoteDesktopPane;
    return function RemoteDesktopPaneHost({
      recoveryActive: _recoveryActive,
      ...props
    }: RemoteDesktopPaneLazyProps) {
      return <Pane {...props} />;
    };
  },
  { isWanted: (props) => props.recoveryActive ?? props.active },
);

function FileTabLoadingFallback() {
  return (
    <div className="nara-file-preview-status is-loading" role="status" aria-busy="true">
      <Spinner size={14} />
    </div>
  );
}

function FilePreviewModalLoadingFallback({ onClose }: { onClose: () => void }) {
  useDismissableLayer({
    escapeCapture: false,
    stopEscapePropagation: false,
    onEscapeKeyDown: onClose,
  });
  return (
    <div
      className="nara-file-preview-backdrop"
      role="status"
      aria-busy="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <Spinner size={16} />
    </div>
  );
}

const FileTabPreview = lazyView(
  () => import('./FilePreviewPane'),
  (mod) => mod.FileTabPreview,
  { isWanted: (props) => props.active, fallback: <FileTabLoadingFallback /> },
);

const FilePreviewModal = lazyView(
  () => import('./FilePreviewModal'),
  (mod) => mod.FilePreviewModal,
  { fallback: (props) => <FilePreviewModalLoadingFallback onClose={props.onClose} /> },
);

const EMPTY_GENERATED_FILES: readonly GeneratedFileEntry[] = [];
const EMPTY_SIDEBAR_FILES_RESULT: ThreadSidebarFilesResult = { files: [], omittedCount: 0 };
const MAX_SIDEBAR_TRUNCATED_DETAIL_LOADS = 4;

export const preloadFileTabPreview = FileTabPreview.preload;
export const isFileTabPreviewLoaded = FileTabPreview.isLoaded;
export const preloadFilePreviewModal = FilePreviewModal.preload;
export const isFilePreviewModalLoaded = FilePreviewModal.isLoaded;
export const preloadRemoteDesktopPane = RemoteDesktopPane.preload;
export const isRemoteDesktopPaneLoaded = RemoteDesktopPane.isLoaded;

export function ThreadView({
  accountScope = '',
  authIdentity = null,
  featureTabs,
  activeTabId,
  activeThread,
  messages,
  streaming,
  pendingInteractions: pendingInteractionsProp,
  pendingInteractionsKnown = true,
  inputProjection: inputProjectionProp = null,
  modelSwitchIntent = null,
  pendingCreation = null,
  onConfirmPendingCreation,
  inTurn,
  modelRetry = null,
  backgroundToolWait = null,
  liveGeneration = null,
  telemetrySource = null,
  sessionUsage = null,
  awaitingTurnStart = false,
  loadingMessages,
  historyFresh = true,
  hasMoreOlder = false,
  loadingOlder = false,
  canLoadOlderRemote = false,
  onLoadOlder,
  onLoadWorkDetails,
  workDetailsInvalidationRev,
  onTrimToRecentWindow,
  onRegisterScrollAnchorCapture,
  shortcuts,
  shortcutBindings,
  sendMode = DEFAULT_COMPOSER_SEND_MODE,
  isMobile = false,
  embedded = false,
  urlAnchorContext,
  covered = false,
  panelCovered = false,
  chatHidden = false,
  headerTitle,
  leadingControl,
  headerExtraAction,
  rightSidebar,
  executorDevice = null,
  knownDevices = NO_KNOWN_DEVICES,
  executorHasSyncError = false,
  legacyTransportConfirmed = false,
  agentNetPromptDismissed = false,
  onDismissAgentNetPrompt,
  onOpenDeviceStatus,
  onSelectTab,
  onCloseTab,
  onOpenFeatureTab,
  onNewThread,
  onSwitchModel,
  onSetPermissionMode,
  renderFeatureTab,
  onSend: onSendProp,
  onAbort,
  onResumeQueue: onResumeQueueProp,
  onRetryInputError: onRetryInputErrorProp,
  onClearInputError: onClearInputErrorProp,
  onCancelAutoContinue: onCancelAutoContinueProp,
  onRemoveQueuedInput: onRemoveQueuedInputProp,
  onMoveQueuedInput: onMoveQueuedInputProp,
  onMutateUnsentInput: onMutateUnsentInputProp,
  onWithdrawQueuedInput: onWithdrawQueuedInputProp,
  onGetQueuedInputReceipt,
  onSetQueuedInputEditLock,
  onSteerQueuedInput: onSteerQueuedInputProp,
  onEditPendingCreation,
  onRetryPendingCreation,
  onDismissPendingCreation,
  onArchiveToggle,
  archiveDisabled,
  onResolveInteraction,
  threadSchedules,
  onToggleSchedulePause,
  onRunScheduleNow,
  onDeleteSchedule,
  onOpenAutomation,
  onOpenAutomationById,
  onOpenMessageSender,
  resolveMessageSenderHome,
  onScheduleHydrated,
  buddyId = null,
  forkingMessageClientId = null,
  onForkMessage,
  onDeleteMessage,
  onLoadMessageAroundClientId,
  onPluginPageReady,
  canEnableOrcaTeam = false,
  orcaTeamActive = false,
  onEnableOrcaTeam,
  onToast,
}: ThreadViewProps) {
  const { locale, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const mountedRef = useRef(true);
  const activeThreadIdRef = useRef(activeThread.id);
  activeThreadIdRef.current = activeThread.id;
  const accountScopeRef = useRef(accountScope);
  accountScopeRef.current = accountScope;
  const coveredRef = useRef(covered);
  coveredRef.current = covered;
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const visibleMessagesRef = useRef<RawMessage[]>(messages);

  const taskMoveFence = useMemo(
    () => resolveTaskMoveFence(activeThread.taskMove, knownDevices),
    [activeThread.taskMove, knownDevices],
  );
  const taskMoveDeviceName = taskMoveFence?.deviceName ?? t('thread.taskMoveAnotherComputer');
  const isPluginPage = activeThread.source === 'plugin-page';
  const activeFeatureTab =
    activeTabId !== THREAD_CHAT_TAB_ID
      ? (featureTabs.find((tab) => tab.id === activeTabId) ?? null)
      : null;
  const isChatTabActive = activeFeatureTab === null;
  const isChatTabActiveRef = useRef(isChatTabActive);
  isChatTabActiveRef.current = isChatTabActive;
  const creationPending = Boolean(pendingCreation);
  const sessionResourceEligible =
    !isPluginPage &&
    !creationPending &&
    activeThread.status === 'active' &&
    !activeThread.remoteHostId;
  const sessionResources = useSessionResourceCards({
    deviceId: sessionResourceEligible ? activeThread.executorId : undefined,
    sessionId: sessionResourceEligible ? activeThread.sessionId : undefined,
    source: sessionResourceEligible ? activeThread.source : undefined,
    connected: activeThread.executorOnline,
    active: isChatTabActive && !covered,
    readOnly: Boolean(taskMoveFence),
    running: inTurn,
    onToast,
  });
  const canCompose =
    !taskMoveFence &&
    !isPluginPage &&
    !(sessionResources.blocked && activeThread.executorOnline);
  const acceptsInput = activeThread.executorOnline && canCompose;
  const resolvedPresence = useExecutorPresence()(
    activeThread.executorId,
    activeThread.executorOnline,
  );
  const executorPresence =
    activeThread.orcaWorkerState === 'unreachable' ? 'offline' : resolvedPresence;
  const withdrawnQuestions = useSyncExternalStore(withdrawnQuestionStore.subscribe, () =>
    taskMoveFence ? NO_PENDING_INTERACTIONS : withdrawnQuestionStore.list(activeThread.id),
  );
  const pendingInteractions = useMemo(() => {
    if (taskMoveFence) return NO_PENDING_INTERACTIONS;
    const live = pendingInteractionsProp.filter(
      (entry) =>
        !withdrawnQuestionStore.isWithdrawn(
          activeThread.id,
          entry.request?.requestId ?? entry.requestId,
        ),
    );
    return live.length === pendingInteractionsProp.length ? pendingInteractionsProp : live;
  }, [activeThread.id, pendingInteractionsProp, taskMoveFence, withdrawnQuestions]);
  const sendToThread: typeof onSendProp = taskMoveFence
    ? async () => {
        throw new Error(
          t(taskMoveFence.state === 'moved' ? 'thread.taskMoved' : 'thread.taskMoving', {
            device: taskMoveDeviceName,
          }),
        );
      }
    : onSendProp;
  const inputProjection = useMemo(
    () => withoutHiddenQueueItems(inputProjectionProp),
    [inputProjectionProp],
  );
  const inputProjectionRef = useRef(inputProjection);
  inputProjectionRef.current = inputProjection;

  const onResumeQueue = taskMoveFence ? undefined : onResumeQueueProp;
  const onRetryInputError = taskMoveFence ? undefined : onRetryInputErrorProp;
  const onWithdrawQueuedInput = taskMoveFence ? undefined : onWithdrawQueuedInputProp;
  const onSteerQueuedInput = taskMoveFence ? undefined : onSteerQueuedInputProp;
  const onClearInputError = taskMoveFence ? undefined : onClearInputErrorProp;
  const onCancelAutoContinue = taskMoveFence ? undefined : onCancelAutoContinueProp;
  const onRemoveQueuedInput = taskMoveFence ? undefined : onRemoveQueuedInputProp;
  const onMoveQueuedInput = taskMoveFence ? undefined : onMoveQueuedInputProp;
  const onMutateUnsentInput = taskMoveFence ? undefined : onMutateUnsentInputProp;

  const [aborting, setAborting] = useState(false);
  const [withdrawingEditClientId, setWithdrawingEditClientId] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageTarget | null>(null);
  const [filePreview, setFilePreview] = useState<FilePreviewTarget | null>(null);
  const [activeInteractionId, setActiveInteractionId] = useState<string | null>(null);
  const [interactionsCollapsed, setInteractionsCollapsed] = useState(false);
  const seenBlockingInteractionIdsRef = useRef<Set<string>>(new Set());
  const composerRef = useRef<MarkdownComposerHandle | null>(null);
  const composerBoxRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const shownFileTabsRef = useRef<{ threadId: string; ids: Set<string> }>({
    threadId: activeThread.id,
    ids: new Set(),
  });
  const [isCoarsePointer, setIsCoarsePointer] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(hover: none), (pointer: coarse)').matches;
  });
  const sendTooltipId = useId();
  const rightSidebarId = useId();
  const rightSidebarToggleRef = useRef<HTMLButtonElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [localRightOpen, setLocalRightOpen] = useState(false);
  const [localRightWidth, setLocalRightWidth] = useState(RIGHT_SIDEBAR_DEFAULT_WIDTH);
  const rightSidebarOpen = rightSidebar ? rightSidebar.open : localRightOpen;
  const setRightSidebarOpen = rightSidebar ? rightSidebar.setOpen : setLocalRightOpen;
  const rightSidebarWidth = rightSidebar ? rightSidebar.width : localRightWidth;
  const rightSidebarResizing = rightSidebar ? rightSidebar.resizing : false;
  const [plainEnterSends, setPlainEnterSends] = useState(() => sendMode !== 'mod-enter');
  const isTouchOnly = useVirtualKeyboardActive();

  const workScope = makeThreadKey(activeThread.executorId, activeThread.sessionId ?? '');
  const forgottenWorkRevRef = useRef(workDetailsInvalidationRev);
  useEffect(() => {
    if (forgottenWorkRevRef.current === workDetailsInvalidationRev) return;
    forgottenWorkRevRef.current = workDetailsInvalidationRev;
    forgetWorkMemory(workScope);
  }, [workDetailsInvalidationRev, workScope]);

  const queueMove = useQueueMove({
    threadId: activeThread.id,
    executorId: activeThread.executorId,
    executorOnline: activeThread.executorOnline && !taskMoveFence,
    queueOrderKey: (inputProjection?.pendingQueue ?? []).map((item) => item.clientId).join('\u0000'),
    onMove: onMoveQueuedInput,
    reportFailure: (failed) => setSendError(failed ? t('thread.queueMoveFailed') : null),
  });

  const attachments = useComposerAttachments({
    executorId: activeThread.executorId,
    scopeKey: activeThread.id,
    enabled: activeThread.executorOnline,
    discardOnScopeChange: false,
  });
  const pendingSend = useIdempotentSend(attachments.reuploadProtectedItems);
  const { clientIdRef: pendingSendClientIdRef, invalidate: invalidatePendingSend } = pendingSend;

  const focusComposerEnd = useCallback(() => {
    if (coveredRef.current) return;
    window.requestAnimationFrame(() => {
      if (coveredRef.current) return;
      composerRef.current?.focus('end');
    });
  }, []);

  const draftBridge = useThreadDraftBridge({
    accountScope,
    accountScopeRef,
    activeThread,
    activeThreadIdRef,
    mountedRef,
    composerRef,
    attachments,
    pendingSendClientIdRef,
    invalidatePendingSend,
    focusComposerEnd,
    inputProjection,
    hasTaskMoveFence: Boolean(taskMoveFence),
    withdrawingEditClientId,
    setInteractionsCollapsed,
  });

  const dropZone = useFileDropZone({
    enabled: canCompose,
    onDropFiles: (files) => {
      pendingSend.invalidate();
      attachments.addFiles(files);
    },
  });

  const outboxScope = accountScope || 'anonymous';
  const outboxEntries = useOutbox(outboxScope, activeThread.id);
  const unsentLayoutKey = [
    ...(inputProjection?.unsentInputs ?? []).map(
      (entry) => `${entry.item.clientId}\u0000${entry.generation}`,
    ),
    ...outboxEntries.map((entry) => `${entry.clientId}\u0000${entry.state}\u0000${entry.createdAt}`),
  ].join('\u0001');

  const scroll = useThreadScrollPagination({
    mountedRef,
    activeThreadIdRef,
    activeThread,
    embedded,
    urlAnchorContext,
    isChatTabActive,
    isChatTabActiveRef,
    messages,
    messagesRef,
    visibleMessagesRef,
    unsentLayoutKey,
    streaming,
    hasMoreOlder,
    loadingMessages,
    canLoadOlderRemote,
    onLoadOlder,
    onTrimToRecentWindow,
    onRegisterScrollAnchorCapture,
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(hover: none), (pointer: coarse)');
    const update = () => setIsCoarsePointer(mq.matches);
    update();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update);
      return () => mq.removeEventListener('change', update);
    }
    mq.addListener(update);
    return () => mq.removeListener(update);
  }, []);

  const tabStripState = useThreadTabStrip({
    activeThreadId: activeThread.id,
    featureTabs,
    activeFeatureTabId: activeFeatureTab?.id,
    onSelectTab,
  });

  const safetyRefusalCallbacksRef = useRef<{
    onModelSwitchSucceeded?: (
      threadId: string,
      modelId: string,
      meta?: ModelSwitchSucceededMeta,
    ) => void;
    onModelSwitchSettled?: (
      threadId: string,
      outcome: ModelSwitchSettleOutcome,
      modelId?: string,
      route?: SafetyRefusalModelRoute,
      catalogSources?: ModelPickerSources,
    ) => void;
  }>({});
  const inFlightSendScopesByThreadRef = useRef<Map<string, string[]>>(new Map());
  const isSendDispatchInFlight = useCallback(
    (threadId: string) => isScopedSendDispatchInFlight(accountScopeRef.current, threadId),
    [],
  );
  const beginSendDispatch = useCallback((threadId: string) => {
    const scope = accountScopeRef.current;
    const stack = inFlightSendScopesByThreadRef.current.get(threadId) ?? [];
    stack.push(scope);
    inFlightSendScopesByThreadRef.current.set(threadId, stack);
    beginScopedSendDispatch(scope, threadId);
  }, []);
  const endSendDispatch = useCallback((threadId: string) => {
    const stack = inFlightSendScopesByThreadRef.current.get(threadId);
    const scope = stack?.pop() ?? accountScopeRef.current;
    if (stack && stack.length === 0) {
      inFlightSendScopesByThreadRef.current.delete(threadId);
    }
    endScopedSendDispatch(scope, threadId);
  }, []);

  const modelQueue = useThreadModelSwitchQueue({
    accountScope,
    activeThread,
    activeThreadIdRef,
    mountedRef,
    acceptsInput,
    creationPending,
    covered,
    isChatTabActive,
    modelSwitchIntent,
    onSwitchModel,
    onModelSwitchSucceeded: (threadId, modelId, meta) =>
      safetyRefusalCallbacksRef.current.onModelSwitchSucceeded?.(threadId, modelId, meta),
    onModelSwitchSettled: (threadId, outcome, modelId, route, catalogSources) =>
      safetyRefusalCallbacksRef.current.onModelSwitchSettled?.(
        threadId,
        outcome,
        modelId,
        route,
        catalogSources,
      ),
    onSetPermissionMode,
    isSendDispatchInFlight,
    setSendError,
    tRef,
  });

  const slashPluginEngineActive =
    isPluginEngineProviderId(modelQueue.effectiveModelRoute.providerId) ||
    modelQueue.effectiveModelRoute.agentKind === 'acp';
  const compactChannel = useMemo(
    () =>
      resolveCompactChannel(
        activeThread,
        modelQueue.agentCapabilities,
        !acceptsInput || creationPending,
      ),
    [activeThread, modelQueue.agentCapabilities, acceptsInput, creationPending],
  );
  const pendingQueueCount = inputProjection?.pendingQueue.length ?? 0;
  const compactDisabledReason = useMemo(() => {
    if (!compactChannel) return null;
    if (!activeThread.executorOnline || !canLoadOlderRemote) {
      return t('thread.sidebar.usage.compactOffline');
    }
    if ((sessionUsage?.contextTokens ?? 0) <= 0) {
      return t('thread.sidebar.usage.compactEmpty');
    }
    if (inTurn || (compactChannel === 'claude-input' && pendingQueueCount > 0)) {
      return t('thread.sidebar.usage.compactBusy');
    }
    return null;
  }, [
    compactChannel,
    activeThread.executorOnline,
    canLoadOlderRemote,
    sessionUsage?.contextTokens,
    inTurn,
    pendingQueueCount,
    t,
  ]);
  const handleCompactThread = useCallback(async () => {
    if (!compactChannel) {
      return { kind: 'completed' as const, noop: true };
    }
    return api.compactThread(activeThread.id, compactChannel);
  }, [activeThread.id, compactChannel]);
  const session = useSessionControls({
    activeThread,
    modelQueue,
    pluginEngineActive: slashPluginEngineActive,
    acceptsInput,
    creationPending,
    inTurn,
    covered,
    chatVisible: isChatTabActive && !covered && !panelCovered && !chatHidden,
    planShortcut: shortcutBindings?.togglePlanMode ?? '',
    canCompact: compactChannel !== null,
    compactDisabledReason,
    onCompact: handleCompactThread,
    onPlanChosen: () => keepPlanChoice(outboxScope, activeThread.id),
    onError: setSendError,
    onToast,
  });
  const onSend = session.plan.withPlanMode(sendToThread);
  const slash = useSlashCommands({
    enabled: !covered && acceptsInput && !creationPending && isChatTabActive,
    accountScope,
    executorId: activeThread.executorId,
    agentKind: modelQueue.effectiveModelRoute.agentKind,
    workingDir: activeThread.workingDir,
    sessionId: activeThread.sessionId,
    remoteHostId: activeThread.remoteHostId,
    pluginEngineActive: slashPluginEngineActive,
    agentDeviceId: modelQueue.effectiveModelRoute.agentDeviceId,
    composerRef,
    sessionCommands: session.actions.commands,
    onRunSessionCommand: (name, run) => {
      const action = parseSessionAction(`/${name}`);
      if (!action || action.name === 'review') return false;
      composerRef.current?.replaceRun(run, '');
      session.actions.run(action);
      return true;
    },
  });
  const mentions = useAtMentions({
    enabled:
      !covered &&
      acceptsInput &&
      !creationPending &&
      isChatTabActive &&
      !activeThread.remoteHostId,
    executorId: activeThread.executorId,
    agentKind: modelQueue.effectiveModelRoute.agentKind,
    workingDir: activeThread.workingDir,
    composerRef,
  });
  const queueHold = useQueueHold({
    threadId: activeThread.id,
    projection: inputProjection,
    enabled: acceptsInput && !creationPending,
    onError: setSendError,
  });

  const queueEditor = useQueuedItemEditor({
    activeThread,
    activeThreadIdRef,
    accountScopeRef,
    mountedRef,
    coveredRef,
    inputProjection,
    inputProjectionRef,
    messagesRef,
    pendingSendClientIdRef,
    invalidatePendingSend,
    draftBridge,
    modelQueue,
    aborting,
    inputBlocked: sessionResources.blocked,
    hasUploadingAttachments: attachments.hasUploading,
    hasFailedAttachments: attachments.hasFailed,
    withdrawingEditClientId,
    setWithdrawingEditClientId,
    setSendError,
    setInteractionsCollapsed,
    onWithdrawQueuedInput,
    onGetQueuedInputReceipt,
    onSetQueuedInputEditLock,
    onRemoveQueuedInput,
    onSteerQueuedInput,
    onMutateUnsentInput,
    beginSendDispatch,
    endSendDispatch,
    t,
  });

  const cleanupOnUnmountRef = useRef<() => void>(() => {});
  cleanupOnUnmountRef.current = () => {
    scroll.clearOlderRetryTimer();
    scroll.clearProgrammaticScrollRaf();
    queueEditor.releaseAllEditLocksOnUnmount();
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupOnUnmountRef.current();
    };
  }, []);

  const abortAndReleaseTempLock = queueEditor.abortAndReleaseTempLock;
  const resetQueueEditorForThreadSwitch = queueEditor.resetForThreadSwitch;
  const setModelPickerOpen = modelQueue.setModelPickerOpen;
  const setPermissionPickerOpen = modelQueue.setPermissionPickerOpen;
  const setOpenQueueMenu = queueEditor.setOpenQueueMenu;
  const resetDropZoneRef = useRef(dropZone.reset);
  resetDropZoneRef.current = dropZone.reset;
  const clearPendingSendRef = useRef(pendingSend.clear);
  clearPendingSendRef.current = pendingSend.clear;

  useEffect(() => {
    abortAndReleaseTempLock(activeThread.id);
    setSendError(null);
    setModelPickerOpen(false);
    setPermissionPickerOpen(false);
    resetDropZoneRef.current();
    setAborting(false);
    resetQueueEditorForThreadSwitch();
    clearPendingSendRef.current();
    setLightboxImage(null);
    setFilePreview(null);
    setActiveInteractionId(null);
    setInteractionsCollapsed(false);
    seenBlockingInteractionIdsRef.current = new Set();
  }, [
    abortAndReleaseTempLock,
    activeThread.id,
    resetQueueEditorForThreadSwitch,
    setModelPickerOpen,
    setPermissionPickerOpen,
  ]);

  useEffect(() => {
    if (isMobileRef.current) setRightSidebarOpen(false);
  }, [activeThread.id, setRightSidebarOpen]);

  useEffect(() => {
    if (!covered) return;
    setLightboxImage(null);
    setFilePreview(null);
    setModelPickerOpen(false);
    setPermissionPickerOpen(false);
    setOpenQueueMenu(null);
    abortAndReleaseTempLock();
    if (isMobileRef.current) setRightSidebarOpen(false);
  }, [
    abortAndReleaseTempLock,
    covered,
    setModelPickerOpen,
    setOpenQueueMenu,
    setPermissionPickerOpen,
    setRightSidebarOpen,
  ]);

  const hasStreaming = Boolean(
    streaming.text ||
      streaming.thinking ||
      streaming.tools.length > 0 ||
      (streaming.timeline?.length ?? 0) > 0,
  );
  const isStreaming = isConfirmedStreamingState({
    inTurn,
    streamingHasContent: hasStreaming && !streaming.settling,
    awaitingTurnStart,
    inputProjection,
  });
  const useQueueDropdownMenu = isMobile || isCoarsePointer;
  const composerHasInput = Boolean(draftBridge.draft.trim()) || attachments.items.length > 0;

  const handleComposerPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const box = composerBoxRef.current;
    if (e.pointerType !== 'mouse' || !box) return;
    const rect = box.getBoundingClientRect();
    box.style.setProperty('--nara-dock-x', `${Math.round(e.clientX - rect.left)}px`);
    box.style.setProperty('--nara-dock-y', `${Math.round(e.clientY - rect.top)}px`);
  }, []);

  const actionButton = resolveComposerActionButton({
    canCompose,
    canAbort: activeThread.executorOnline && !taskMoveFence && !isPluginPage,
    aborting,
    awaitingTurnStart,
    isStreaming,
    hasText: Boolean(draftBridge.draft.trim()),
    attachmentCount: attachments.items.length,
    attachmentsSendable: attachments.sendable,
  });

  const stopButton = isStreaming
    ? resolveComposerActionButton({
        canCompose,
        canAbort: activeThread.executorOnline && !taskMoveFence && !isPluginPage,
        aborting,
        awaitingTurnStart: false,
        isStreaming,
        hasText: false,
        attachmentCount: 0,
        attachmentsSendable: true,
      })
    : null;

  const useModEnterShortcut = !plainEnterSends || isTouchOnly;
  const findCombo = shortcutBindings?.findInThread;
  const headerShortcuts = useMemo(
    () => ({
      ...shortcuts,
      find: findCombo ? formatShortcutForDisplay(findCombo, detectIsMac()) : undefined,
    }),
    [shortcuts, findCombo],
  );
  const activeSendShortcut = useModEnterShortcut ? shortcuts.sendMessage : 'Enter';
  const activeSendAriaShortcut = useModEnterShortcut
    ? formatShortcutForAria('Mod+Enter', detectIsMac())
    : 'Enter';
  const sendTooltip: { label: string; shortcut: string | null; ariaShortcut: string | null } =
    !attachments.sendable
      ? { label: t('composer.attachFailedSend'), shortcut: null, ariaShortcut: null }
      : actionButton.mode === 'enqueue'
            ? {
                label: t('thread.queueSend'),
                shortcut: activeSendShortcut,
                ariaShortcut: activeSendAriaShortcut,
              }
            : {
                label: t('thread.send'),
                shortcut: activeSendShortcut,
                ariaShortcut: activeSendAriaShortcut,
              };

  const outbox = useThreadOutboxActions({
    outboxScope,
    accountScope,
    activeThread,
    activeThreadIdRef,
    draftBridge,
    queueEditor,
    attachments,
    editsWholeTask:
      pendingCreation?.status === 'waiting' &&
      !pendingCreation.sessionCreated &&
      outboxEntries.filter((entry) => entry.state !== 'withdrawn').length === 1,
    onEditTask: onEditPendingCreation,
  });
  const submit = useThreadSubmit({
    outboxScope,
    activeThread,
    activeThreadIdRef,
    accountScopeRef,
    mountedRef,
    scroll,
    modelQueue,
    draftBridge,
    actionButton,
    attachments,
    pendingSend,
    plan: session.plan,
    acceptsInput,
    creationPending,
    waitingCount: outboxEntries.filter((entry) => entry.state !== 'failed').length,
    isStreaming,
    aborting,
    setAborting,
    setSendError,
    resolveSendPayload: slash.resolveSendPayload,
    onSend: sendToThread,
    onWithdrawQueuedInput,
    onStopped: (entry: OutboxEntry) => outbox.edit(entry),
    onAbort,
    beginSendDispatch,
    endSendDispatch,
  });
  const { handleSubmit, handleAbort } = submit;

  const canSendNow = actionButton.kind === 'send' && !actionButton.disabled;
  const steerable =
    isStreaming &&
    acceptsInput &&
    !creationPending &&
    !session.plan.enabled &&
    !inputProjection?.steerUnsupported &&
    !resolveQueuePauseState(inputProjection).paused;
  const steerReady = steerable && canSendNow && actionButton.mode === 'enqueue';
  const submitDraft = async () => {
    const written = draftBridge.draft;
    const action = canSendNow ? parseSessionAction(written) : null;
    if (action && !acceptsInput) {
      setSendError(t('thread.error.notConnected'));
      return;
    }
    if (action && (await slash.ownsCommand(action.name))) {
      if (draftBridge.draftRef.current !== written || activeThreadIdRef.current !== activeThread.id) {
        return;
      }
      if (session.actions.run(action)) composerRef.current?.replaceText('');
      return;
    }
    handleSubmit();
  };
  const transcriptItemsRef = useRef<readonly TranscriptItem[]>([]);
  const recallPrompt = usePromptHistory({
    threadId: activeThread.id,
    itemsRef: transcriptItemsRef,
    draftRef: draftBridge.draftRef,
    blocked: slash.open || mentions.open,
    composerRef,
  });
  const handleComposerKeyDown = (event: KeyboardEvent): boolean => {
    if (slash.onKeyDownIntercept(event) || mentions.onKeyDownIntercept(event)) return true;
    if (recallPrompt(event)) return true;
    const steers = steerReady && matchesShortcut(event, STEER_SHORTCUT, detectIsMac());
    if (!steers) return false;
    event.preventDefault();
    if (!event.repeat) handleSubmit({ steer: true });
    return true;
  };

  const projectBadgeLabel =
    (activeThread.projectName && activeThread.projectName.trim()) ||
    (activeThread.workingDir
      ? (activeThread.workingDir.split(/[\\/]/).filter(Boolean).pop() ?? activeThread.workingDir)
      : null);

  const activeErrorPersistId =
    inputProjection?.error && inputProjection.errorPersistId
      ? inputProjection.errorPersistId
      : null;
  const visibleMessages = useMemo(() => {
    const shown = activeErrorPersistId
      ? messages.filter(
          (m) =>
            m.role !== 'error' ||
            (m.id !== activeErrorPersistId && m.clientId !== activeErrorPersistId),
        )
      : messages;
    if (!queueEditor.unsentClientIdsKey) return shown;
    const retained = new Set(queueEditor.unsentClientIdsKey.split('\u0000'));
    return shown.filter((m) => Boolean(m.id) || !m.clientId || !retained.has(m.clientId));
  }, [messages, activeErrorPersistId, queueEditor.unsentClientIdsKey]);
  visibleMessagesRef.current = visibleMessages;

  const pendingInteractionIds = useMemo(() => {
    if (!pendingInteractionsKnown) return undefined;
    const ids = new Set<string>();
    for (const entry of pendingInteractionsProp) {
      const reqId = entry.request?.requestId ?? entry.requestId;
      if (typeof reqId === 'string' && reqId) ids.add(reqId);
    }
    return ids;
  }, [pendingInteractionsProp, pendingInteractionsKnown]);

  const autoResumePending = inputProjection?.autoResumePending ?? null;
  const transcriptItems = useMemo(
    () =>
      buildTranscriptItems(visibleMessages, hasStreaming ? streaming : null, inTurn, {
        pendingInteractionIds,
        autoResumePending,
        sessionId: activeThread.sessionId,
      }),
    [
      visibleMessages,
      hasStreaming,
      streaming,
      inTurn,
      pendingInteractionIds,
      autoResumePending,
      activeThread.sessionId,
    ],
  );
  transcriptItemsRef.current = transcriptItems;
  const threadPlan = useMemo(
    () =>
      deriveThreadPlan(visibleMessages, hasStreaming ? streaming : null, {
        inTurn,
        taskHistoryMayBeIncomplete: hasMoreOlder,
      }),
    [visibleMessages, hasStreaming, streaming, inTurn, hasMoreOlder],
  );
  const trailingTranscriptItem = transcriptItems[transcriptItems.length - 1];
  const hasTrailingRunningActivity =
    trailingTranscriptItem?.kind === 'activity' && trailingTranscriptItem.running;
  const recoveryProgress = inputProjection?.autoResumeRecovery ?? (inTurn ? modelRetry : null);
  const recoveryLabel = recoveryProgress ? formatModelRetryProgress(recoveryProgress, t) : null;
  const providerGuidance = formatProviderGuidance(inTurn ? modelRetry?.providerGuidance : undefined, t);
  const waitingLabel =
    inTurn && backgroundToolWait ? formatBackgroundToolWaitStatus(backgroundToolWait, t) : null;
  const autoContinueWait = useAutoContinueWait(inputProjection);
  const inputErrorText = inputProjection?.error
    ? localizeCodedError(inputProjection.error, t, {
        locale,
        reason: inputProjection.errorReason,
        projection: inputProjection,
      })
    : '';

  const transcriptRows = useMemo(
    () => buildTranscriptRows(transcriptItems, inTurn),
    [transcriptItems, inTurn],
  );
  const transcriptRowsRef = useRef(transcriptRows);
  transcriptRowsRef.current = transcriptRows;
  const startedTasksByKey = useMemo(
    () =>
      isSharedTaskPeer(activeThread.executorId)
        ? new Map<string, StartedTask[]>()
        : placeStartedTasks(transcriptRows, activeThread.executorId),
    [transcriptRows, activeThread.executorId],
  );
  const generatedFilesByKey = useMemo(
    () => collectGeneratedFilesByTurn(visibleMessages, transcriptRows),
    [visibleMessages, transcriptRows],
  );
  const turnChanges = useTurnChangeSets({
    deviceId: activeThread.executorId,
    sessionId: activeThread.sessionId,
    running: inTurn,
    enabled:
      !isPluginPage &&
      !covered &&
      !creationPending &&
      activeThread.executorOnline &&
      !loadingMessages,
  });
  const turnChangeSetsByKey = useMemo(
    () => placeTurnChangeSets(transcriptRows, turnChanges.summaries),
    [transcriptRows, turnChanges.summaries],
  );
  const historyClientIds = useMemo(
    () => new Set(visibleMessages.flatMap((m) => (m.clientId ? [m.clientId] : []))),
    [visibleMessages],
  );
  const storedClientIds = useMemo(
    () => new Set(visibleMessages.flatMap((m) => (m.id && m.clientId ? [m.clientId] : []))),
    [visibleMessages],
  );
  const pendingSendKey = `${accountScope ?? ''}\u0000${activeThread.id}`;
  const storedPendingSends = draftBridge.pendingSends[pendingSendKey];
  const { failedRows, pendingSends } = useThreadOutbox({
    outboxScope,
    activeThread,
    inputProjection,
    historyClientIds: storedClientIds,
    entries: outboxEntries,
    storedPendingSends,
    isStreaming,
    onDelivered: pendingCreation?.status === 'waiting' ? onConfirmPendingCreation : undefined,
  });
  const unsentRows = useMemo(
    () => [
      ...visibleUnsentInputs(inputProjection, historyClientIds).map(unsentTimelineRow),
      ...failedRows,
    ],
    [inputProjection, historyClientIds, failedRows],
  );
  const timelineRows = useMemo(
    () => placeUnsentRows(transcriptRows, unsentRows),
    [transcriptRows, unsentRows],
  );
  const displayRows = useMemo(
    () => foldRelayRounds(timelineRows, inTurn, (key) => startedTasksByKey.has(key)),
    [timelineRows, inTurn, startedTasksByKey],
  );
  const displayRowsRef = useRef(displayRows);
  displayRowsRef.current = displayRows;

  const { queuedPendingSends, tailPendingSends, composerProjection } = useMemo(
    () => presentPendingSends(pendingSends, inputProjection, historyClientIds),
    [pendingSends, inputProjection, historyClientIds],
  );
  const retained = useMemo(
    () => reconcilePendingSends(storedPendingSends ?? [], inputProjection, historyClientIds),
    [storedPendingSends, inputProjection, historyClientIds],
  );
  usePendingSendsReconcile({
    activeThreadId: activeThread.id,
    pendingSendKey,
    storedPendingSends,
    retained,
    inputProjection,
    onGetQueuedInputReceipt,
    updatePendingSends: draftBridge.updatePendingSends,
  });
  const offlineReason =
    acceptsInput && pendingCreation?.status !== 'waiting'
      ? t('outbox.waitingTurn')
      : t(creationPending ? 'outbox.taskWaiting' : 'outbox.waitingFor', { device: activeThread.executorName });

  const newestTailPendingSendId = tailPendingSends[tailPendingSends.length - 1]?.clientId ?? null;

  const [turnsEnded, setTurnsEnded] = useState(0);
  const [prevInTurn, setPrevInTurn] = useState(inTurn);
  if (inTurn !== prevInTurn) {
    setPrevInTurn(inTurn);
    if (prevInTurn) setTurnsEnded((n) => n + 1);
  }
  const prSignal = useMemo(() => derivePrSignal(transcriptItems), [transcriptItems]);
  const prEntries = useThreadPrStatus({
    threadId: activeThread.id,
    enabled:
      !isPluginPage &&
      !covered &&
      !creationPending &&
      activeThread.executorOnline &&
      Boolean(activeThread.sessionId) &&
      !loadingMessages,
    signal: `${prSignal}|${turnsEnded}`,
  });
  const prAttentionTone = useMemo(() => resolvePrAttentionTone(prEntries), [prEntries]);
  useEffect(() => {
    if (!rightSidebarOpen || isPluginPage || covered || !activeThread.executorOnline) return;
    const truncated = turnChanges.summaries.filter(
      (summary) =>
        hasReviewableTurnChanges(summary) && summary.fileCount > summary.files.length,
    );
    if (truncated.some((summary) => turnChanges.loadingDetailById[summary.id])) return;
    const settledCount = truncated.filter(
      (summary) => turnChanges.detailsById[summary.id] || turnChanges.detailErrorById[summary.id],
    ).length;
    if (settledCount >= MAX_SIDEBAR_TRUNCATED_DETAIL_LOADS) return;
    const nextSummary = truncated
      .filter(
        (summary) =>
          !turnChanges.detailsById[summary.id] && !turnChanges.detailErrorById[summary.id],
      )
      .sort(
        (a, b) =>
          Number(b.workspaceState === 'undone') - Number(a.workspaceState === 'undone') ||
          (b.completedAt || b.createdAt || 0) - (a.completedAt || a.createdAt || 0),
      )[0];
    if (nextSummary) {
      void turnChanges.loadDetail(nextSummary.id);
    }
  }, [
    rightSidebarOpen,
    isPluginPage,
    covered,
    activeThread.executorOnline,
    turnChanges.summaries,
    turnChanges.detailsById,
    turnChanges.loadingDetailById,
    turnChanges.detailErrorById,
    turnChanges.loadDetail,
  ]);
  const trimmedPrefixRef = useRef<{
    threadId: string;
    prevMessages: readonly RawMessage[];
    prefixFiles: readonly GeneratedFileEntry[];
  }>({
    threadId: activeThread.id,
    prevMessages: [],
    prefixFiles: EMPTY_GENERATED_FILES,
  });
  const sidebarGeneratedState = useMemo(() => {
    if (isPluginPage) {
      return {
        files: EMPTY_GENERATED_FILES,
        prefixFiles: EMPTY_GENERATED_FILES,
      };
    }
    const prev = trimmedPrefixRef.current;
    let nextPrefixFiles: readonly GeneratedFileEntry[] = EMPTY_GENERATED_FILES;
    if (hasMoreOlder && visibleMessages.length > 0 && prev.threadId === activeThread.id) {
      nextPrefixFiles = prev.prefixFiles;
      if (prev.prevMessages.length > visibleMessages.length) {
        const firstCurrent = visibleMessages[0]!;
        const firstKey = firstCurrent.id || firstCurrent.clientId || null;
        const trimIdx = prev.prevMessages.findIndex((msg) =>
          msg === firstCurrent ||
          (firstKey !== null && (msg.id === firstKey || msg.clientId === firstKey)),
        );
        if (trimIdx > 0) {
          nextPrefixFiles = collectTrimmedPrefixGeneratedFiles(
            prev.prevMessages,
            trimIdx,
            activeThread.workingDir,
            prev.prefixFiles,
          );
        } else if (trimIdx === 0) {
          nextPrefixFiles = EMPTY_GENERATED_FILES;
        }
      }
    }
    return {
      files: collectThreadGeneratedFiles(
        visibleMessages,
        activeThread.workingDir,
        nextPrefixFiles.length > 0 ? nextPrefixFiles : undefined,
      ),
      prefixFiles: nextPrefixFiles,
    };
  }, [isPluginPage, activeThread.id, activeThread.workingDir, visibleMessages, hasMoreOlder]);
  useEffect(() => {
    trimmedPrefixRef.current = {
      threadId: activeThread.id,
      prevMessages: visibleMessages,
      prefixFiles: sidebarGeneratedState.prefixFiles,
    };
  }, [activeThread.id, visibleMessages, sidebarGeneratedState.prefixFiles]);
  const sidebarGeneratedFiles = sidebarGeneratedState.files;
  const sidebarFilesResult = useMemo(
    () =>
      !rightSidebarOpen || isPluginPage
        ? EMPTY_SIDEBAR_FILES_RESULT
        : aggregateThreadFiles(
            turnChanges.summaries,
            turnChanges.detailsById,
            sidebarGeneratedFiles,
            activeThread.workingDir,
          ),
    [
      rightSidebarOpen,
      isPluginPage,
      turnChanges.summaries,
      turnChanges.detailsById,
      sidebarGeneratedFiles,
      activeThread.workingDir,
    ],
  );
  const resolvedModelSelection = useMemo(
    () => resolveSelectedModel(modelQueue.displayedModelSelection, modelQueue.modelCatalog),
    [modelQueue.displayedModelSelection, modelQueue.modelCatalog],
  );
  const resolvedSidebarModel = resolvedModelSelection
    ? resolvedModelSelection.item.displayName
    : (modelQueue.fallbackModelDisplay?.displayName ?? null);
  const sidebarPermissionLabel = t(
    permissionModeLabelKey(modelQueue.displayedPermissionMode),
  );
  const visibleTokenStats = useMemo(
    () => collectVisibleTokenStats(visibleMessages),
    [visibleMessages],
  );
  const threadHarness = resolveThreadHarness(
    modelQueue.effectiveModelRoute.agentKind ?? activeThread.agentKind,
    modelQueue.effectiveModelRoute.providerId ?? activeThread.providerId,
  );
  const catalogContextWindow = resolvedModelSelection?.harness.contextWindow ?? null;
  const sidebarModelTarget = useMemo(() => {
    const modelId = (
      resolvedModelSelection?.item.modelId ??
      modelQueue.effectiveModelRoute.model ??
      activeThread.model ??
      ''
    ).trim();
    const providerId =
      resolvedModelSelection?.item.providerId ??
      modelQueue.effectiveModelRoute.providerId ??
      activeThread.providerId ??
      null;
    const displayName = resolvedSidebarModel ?? modelId;
    if (!modelId && !providerId) return null;
    const quotaDeviceId = resolvedModelSelection?.item.offline
      ? null
      : (resolvedModelSelection?.item.agentDeviceId ??
        modelQueue.effectiveModelRoute.agentDeviceId ??
        activeThread.agentDeviceId ??
        activeThread.executorId);
    return {
      harness: threadHarness,
      providerId,
      modelId,
      displayName,
      quotaDeviceId,
    };
  }, [
    resolvedModelSelection,
    modelQueue.effectiveModelRoute.model,
    modelQueue.effectiveModelRoute.providerId,
    modelQueue.effectiveModelRoute.agentDeviceId,
    activeThread.model,
    activeThread.providerId,
    activeThread.agentDeviceId,
    activeThread.executorId,
    resolvedSidebarModel,
    threadHarness,
  ]);
  const sidebarModelContextLimit = useThreadModelContextLimit(
    activeThread.id,
    activeThread.executorId,
    sidebarModelTarget,
    !creationPending &&
      activeThread.executorOnline &&
      canLoadOlderRemote &&
      (threadHarness === 'codex' || Boolean(rightSidebar?.open)),
    threadHarness === 'codex'
      ? `${inTurn ? 1 : 0}:${turnsEnded}:${sessionUsage?.contextWindow ?? 0}`
      : 0,
    accountScope,
  );
  const sidebarContextWindow = resolveEffectiveContextWindow({
    harness: threadHarness,
    sessionWindow: sessionUsage?.contextWindow ?? 0,
    catalogWindow: catalogContextWindow,
    codexContext: sidebarModelContextLimit?.codexContext,
  });
  const sidebarContextPercent = resolveContextPercent(
    sessionUsage?.contextTokens ?? 0,
    sidebarContextWindow,
  );
  const rightSidebarAttention = useMemo(
    () => resolveRightSidebarAttention(prAttentionTone, sidebarContextPercent),
    [prAttentionTone, sidebarContextPercent],
  );
  const sidebarUsage = useMemo<ThreadSidebarUsageInput>(
    () => ({
      accountScope,
      threadId: activeThread.id,
      executorId: activeThread.executorId,
      executorOnline: activeThread.executorOnline,
      controllerOnline: canLoadOlderRemote,
      creationPending,
      sessionUsage,
      catalogContextWindow,
      modelContextLimit: sidebarModelContextLimit,
      modelTarget: sidebarModelTarget,
      visibleTokenStats,
      hasMoreOlder,
      turnsSettled: turnsEnded,
      inTurn,
      paused: Boolean(
        pendingInteractions.length > 0 ||
          modelRetry ||
          inputProjection?.usageLimitWait ||
          inputProjection?.networkRecoveryWait ||
          inputProjection?.tailRecovery ||
          autoResumePending,
      ),
      liveGeneration,
      telemetrySource,
      telemetryVisible: !covered,
      compactChannel,
      compactDisabledReason,
      onCompact: handleCompactThread,
    }),
    [
      accountScope,
      activeThread.id,
      activeThread.executorId,
      activeThread.executorOnline,
      canLoadOlderRemote,
      creationPending,
      sessionUsage,
      catalogContextWindow,
      sidebarModelContextLimit,
      sidebarModelTarget,
      visibleTokenStats,
      hasMoreOlder,
      turnsEnded,
      inTurn,
      pendingInteractions.length,
      modelRetry,
      inputProjection?.usageLimitWait,
      inputProjection?.networkRecoveryWait,
      inputProjection?.tailRecovery,
      autoResumePending,
      liveGeneration,
      telemetrySource,
      covered,
      compactChannel,
      compactDisabledReason,
      handleCompactThread,
    ],
  );
  const trailingTurnRow: 'retrying' | 'waiting' | 'pulse' | null = autoResumePending
    ? null
    : recoveryLabel
      ? 'retrying'
      : waitingLabel
        ? 'waiting'
        : inTurn && !hasTrailingRunningActivity
          ? 'pulse'
          : null;

  useScrollFollowTail({
    scroll,
    messagesRef,
    isChatTabActive,
    inTurn,
    newestTailPendingSendId,
    trailingTurnRow: autoResumePending ? 'retrying' : trailingTurnRow,
    providerGuidance,
  });

  const [expandedWorkKeys, setExpandedWorkKeys] = useState<ReadonlySet<string>>(() => new Set());
  const toggleWorkFold = useCallback((key: string) => {
    setExpandedWorkKeys((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  const toggleRelayFold = useCallback((row: RelayFoldRow) => {
    setExpandedWorkKeys((prev) => {
      const next = new Set(prev);
      if (isRelayFoldOpen(row, prev)) for (const key of row.turnKeys) next.delete(key);
      else next.add(row.key);
      return next;
    });
  }, []);

  const threadCanFork = !activeThread.isBuddyThread && !activeThread.remoteHostId;
  const threadCanDeleteMessage = !activeThread.remoteHostId && !taskMoveFence;

  const helpers = useThreadTranscriptHelpers({
    accountScope,
    activeThread,
    activeThreadIdRef,
    activeTabId,
    mountedRef,
    composerRef,
    scroll,
    modelQueue,
    acceptsInput,
    creationPending,
    isStreaming,
    inTurn,
    hasMoreOlder,
    threadCanFork,
    transcriptItems,
    covered,
    panelCovered,
    chatHidden,
    lightboxImage,
    setLightboxImage,
    filePreview,
    setFilePreview,
    executorDevice,
    executorPresence,
    knownDevices,
    legacyTransportConfirmed,
    agentNetPromptDismissed,
    onSend,
    beginSendDispatch,
    endSendDispatch,
    onOpenFeatureTab,
    onForkMessage,
    onDeleteMessage,
    onOpenMessageSender,
    onToast,
    t,
    tRef,
  });

  const messageTools = useMessageTools({
    activeThread,
    accountScope,
    messages,
    busy: inTurn || isStreaming || awaitingTurnStart,
    acceptsInput: acceptsInput && !creationPending && !taskMoveFence,
    composerLocked: withdrawingEditClientId !== null,
    queuedCount: pendingQueueCount,
    capabilities: modelQueue.agentCapabilities,
    deliver: submit.queueText,
    applyDraft: draftBridge.applyWithdrawnPromptToDraft,
    insertQuote: helpers.handleReplyToSelection,
    onStop: handleAbort,
    onOpenTab: onOpenFeatureTab,
    onToast,
  });

  const deepLink = useMessageDeepLink({
    activeThread,
    embedded,
    urlAnchorContext,
    isChatTabActive,
    covered,
    loadingMessages,
    transcriptItemsLength: transcriptItems.length,
    expandedWorkKeys,
    setExpandedWorkKeys,
    transcriptRowsRef,
    displayRowsRef,
    scroll,
    onLoadMessageAroundClientId,
  });

  const handlePluginPageReady = useMemo(
    () =>
      onPluginPageReady
        ? (ready: boolean) => onPluginPageReady(activeThread.id, ready)
        : undefined,
    [onPluginPageReady, activeThread.id],
  );
  const activeFeatureLabel = activeFeatureTab ? featureTabLabel(activeFeatureTab, t) : null;
  const chatSurfaceVisible =
    isChatTabActive && !covered && !chatHidden && !lightboxImage && !filePreview;
  useBuddyConversationRead({
    activeThread,
    embedded,
    urlAnchorContext,
    isChatTabActive,
    chatVisible: chatSurfaceVisible && !panelCovered,
    busy: inTurn || isStreaming || awaitingTurnStart,
    messages,
    displayRows,
    historyFresh: historyFresh && !loadingMessages,
    hasMoreOlder,
    canLoadOlderRemote,
    onLoadOlder,
    scroll,
  });
  const remoteDesktopRecoveryActive = !covered && !panelCovered && !lightboxImage && !filePreview;
  const activeRemoteDesktopScope =
    activeFeatureTab?.kind === 'remote-desktop'
      ? resolveRemoteDesktopHandoffScope(activeFeatureTab)
      : null;
  const renderedFeaturePanel =
    activeFeatureTab && activeFeatureTab.kind !== 'file'
      ? (renderFeatureTab?.(activeFeatureTab, activeThread) ??
        (activeFeatureTab.kind === 'remote-desktop' && activeRemoteDesktopScope?.valid ? (
          <RemoteDesktopPanelBoundary
            resetKey={`${activeThread.id}:${activeFeatureTab.id}`}
            active={remoteDesktopRecoveryActive}
            onPreloadRetry={preloadRemoteDesktopPane}
            isChunkLoaded={RemoteDesktopPane.isLoaded}
          >
            <RemoteDesktopPane
              deviceId={activeThread.executorId}
              online={activeThread.executorOnline}
              active={!covered}
              recoveryActive={remoteDesktopRecoveryActive}
              linkDirect={executorDevice != null && runnerRouteKind(executorDevice) === 'direct'}
              handoff={activeRemoteDesktopScope.handoff}
            />
          </RemoteDesktopPanelBoundary>
        ) : null))
      : null;

  if (shownFileTabsRef.current.threadId !== activeThread.id) {
    shownFileTabsRef.current = { threadId: activeThread.id, ids: new Set() };
  }
  if (activeFeatureTab?.kind === 'file') {
    const shown = shownFileTabsRef.current.ids;
    for (const id of shown) {
      if (!featureTabs.some((tab) => tab.id === id)) shown.delete(id);
    }
    shown.delete(activeFeatureTab.id);
    shown.add(activeFeatureTab.id);
    for (const id of shown) {
      if (shown.size <= MAX_KEPT_FILE_TABS) break;
      shown.delete(id);
    }
  }
  const fileTabContext = useMemo<MarkdownMediaContext>(
    () => ({
      executorId: activeThread.executorId,
      executorOnline: activeThread.executorOnline,
      workingDir: activeThread.workingDir,
      projectDir: activeThread.projectDir,
      sessionId: activeThread.sessionId,
      remoteHostId: activeThread.remoteHostId,
      onPreviewImage: setLightboxImage,
      onPreviewFile: helpers.handleOpenFile,
    }),
    [
      activeThread.executorId,
      activeThread.executorOnline,
      activeThread.workingDir,
      activeThread.projectDir,
      activeThread.sessionId,
      activeThread.remoteHostId,
      helpers.handleOpenFile,
    ],
  );

  const questionLookupsRef = useRef(new Set<string>());
  const shownInteractionIdRef = useRef<string | null>(null);
  useEffect(() => {
    const threadId = activeThread.id;
    withdrawnQuestionStore.syncFromMessages(threadId, messages);
    if (!activeThread.executorOnline) questionLookupsRef.current.clear();
    if (!pendingInteractionsKnown || loadingMessages || !activeThread.executorOnline) return;
    for (const { requestId, persistId } of withdrawnQuestionStore.missingSources(
      threadId,
      pendingInteractionsProp,
    )) {
      const key = `${threadId}::${requestId}`;
      if (questionLookupsRef.current.has(key)) continue;
      questionLookupsRef.current.add(key);
      void api
        .getMessagesAroundClientId(threadId, persistId, 0)
        .then((rows) => withdrawnQuestionStore.syncFromMessages(threadId, rows))
        .catch(() => undefined);
    }
  }, [
    activeThread.executorOnline,
    activeThread.id,
    loadingMessages,
    messages,
    pendingInteractionsKnown,
    pendingInteractionsProp,
  ]);
  const interactionEntries = useMemo(
    () =>
      withdrawnQuestions.length > 0
        ? [...pendingInteractions, ...withdrawnQuestions]
        : pendingInteractions,
    [pendingInteractions, withdrawnQuestions],
  );

  useEffect(() => {
    const currentBlockingIds = new Set<string>();
    let hasNewBlocking = false;
    for (const entry of interactionEntries) {
      if (!isWebActionableInteraction(entry)) continue;
      const id = entry.request?.requestId ?? entry.requestId ?? null;
      if (!id) continue;
      currentBlockingIds.add(id);
      if (!seenBlockingInteractionIdsRef.current.has(id)) {
        hasNewBlocking = true;
      }
    }
    seenBlockingInteractionIdsRef.current = currentBlockingIds;
    if (currentBlockingIds.size === 0 || hasNewBlocking) {
      setInteractionsCollapsed(false);
    }
  }, [interactionEntries]);

  const resolvedInteractionIndex = (() => {
    if (interactionEntries.length === 0) return -1;
    if (activeInteractionId) {
      const matched = interactionEntries.findIndex(
        (entry) => (entry.request?.requestId ?? entry.requestId ?? null) === activeInteractionId,
      );
      if (matched >= 0) return matched;
    }
    const firstSyncBlocking = interactionEntries.findIndex(
      (entry) => isWebActionableInteraction(entry) && entry.request?.delivery !== 'async',
    );
    if (firstSyncBlocking >= 0) return firstSyncBlocking;
    const shownWithdrawn = interactionEntries.findIndex(
      (entry) =>
        entry.request?.withdrawalReason !== undefined &&
        entry.request.requestId === shownInteractionIdRef.current,
    );
    if (shownWithdrawn >= 0) return shownWithdrawn;
    const firstActionable = interactionEntries.findIndex((entry) =>
      isWebActionableInteraction(entry),
    );
    return firstActionable >= 0 ? firstActionable : 0;
  })();
  const activeInteractionEntry =
    resolvedInteractionIndex >= 0 ? interactionEntries[resolvedInteractionIndex]! : null;
  const activeInteractionReqId =
    activeInteractionEntry?.request?.requestId ?? activeInteractionEntry?.requestId ?? null;
  const hasAnyBlockingInteraction = pendingInteractions.some((entry) =>
    isWebActionableInteraction(entry),
  );
  useEffect(() => {
    shownInteractionIdRef.current = activeInteractionReqId;
  }, [activeInteractionReqId]);
  const canCollapseInteractions = hasAnyBlockingInteraction || withdrawnQuestions.length > 0;
  const activeInteractionCollapsed = canCollapseInteractions && interactionsCollapsed;
  const hideComposerForInteraction = hasAnyBlockingInteraction && !interactionsCollapsed;
  const safetyRefusal = useSafetyRefusalRecovery({
    accountScope,
    activeThread,
    mountedRef,
    inputProjection,
    modelSwitchIntent,
    isStreaming,
    inTurn,
    awaitingTurnStart,
    autoContinueWaitActive: Boolean(autoContinueWait),
    acceptsInput,
    canSwitchModel: modelQueue.canSwitchModel,
    catalogItems: modelQueue.modelCatalog.allItems,
    catalogSources: modelQueue.modelCatalog.aliasSources ?? modelQueue.modelCatalog.sources,
    hideComposerForInteraction,
    modelPickerOpen: modelQueue.modelPickerOpen,
    setModelPickerOpen: modelQueue.setModelPickerOpen,
    setPermissionPickerOpen: modelQueue.setPermissionPickerOpen,
    optimisticModelSelection: modelQueue.optimisticModelSelection,
    hasPendingModelSwitch: modelQueue.hasPendingModelSwitch,
    onRetryInputError,
    beginSendDispatch,
    endSendDispatch,
    setSendError,
    tRef,
  });
  safetyRefusalCallbacksRef.current.onModelSwitchSucceeded = safetyRefusal.noteModelSwitched;
  safetyRefusalCallbacksRef.current.onModelSwitchSettled = safetyRefusal.noteModelSwitchSettled;
  const queuePause = resolveQueuePauseState(composerProjection);
  const hasComposerAuxStrip = Boolean(
    (pendingCreation?.status === 'error' && pendingCreation.error) ||
      inputProjection?.error ||
      (composerProjection &&
        (composerProjection.pendingQueue.length > 0 || queuePause.showPausedStrip)) ||
      queuedPendingSends.length > 0 ||
      draftBridge.stashedDrafts.length > 0 ||
      sendError ||
      attachments.notice,
  );
  const composerHasHiddenDraft =
    hideComposerForInteraction &&
    (withdrawingEditClientId !== null ||
      attachments.items.length > 0 ||
      draftBridge.draft.trim().length > 0 ||
      draftBridge.hasAnyStashedDrafts);

  const filePreviewMediaContext = useMemo(
    () => ({
      executorId: activeThread.executorId,
      executorOnline: activeThread.executorOnline,
      workingDir: activeThread.workingDir,
      projectDir: activeThread.projectDir,
      sessionId: activeThread.sessionId,
      remoteHostId: activeThread.remoteHostId,
    }),
    [
      activeThread.executorId,
      activeThread.executorOnline,
      activeThread.workingDir,
      activeThread.projectDir,
      activeThread.sessionId,
      activeThread.remoteHostId,
    ],
  );  const workspaceTools = workspaceToolsFor(activeThread);
  const subagentPanel =
    activeFeatureTab?.kind === 'subagent' ? (
      <SubagentPane
        tabId={activeFeatureTab.id}
        threadId={activeThread.id}
        online={activeThread.executorOnline}
        active={!covered}
        mediaContext={filePreviewMediaContext}
      />
    ) : null;
  const workspacePanel =
    activeFeatureTab?.kind === 'changes' && workspaceTools.changes ? (
      <ChangesPane
        key={activeThread.id}
        deviceId={activeThread.executorId}
        sessionId={activeThread.sessionId}
        workingDir={activeThread.workingDir ?? null}
        online={activeThread.executorOnline}
        running={inTurn}
        mediaContext={filePreviewMediaContext}
        onOpenFile={helpers.handleOpenFile}
      />
    ) : activeFeatureTab?.kind === 'files' && workspaceTools.files && activeThread.workingDir ? (
      <FilesPane
        key={`${activeThread.id}\0${activeThread.workingDir}`}
        deviceId={activeThread.executorId}
        workingDir={activeThread.workingDir}
        online={activeThread.executorOnline}
        running={inTurn}
        mediaContext={filePreviewMediaContext}
        onOpenFile={helpers.handleOpenFile}
        renderPreview={(tab) => (
          <FileTabPreview
            tab={tab}
            mediaContext={fileTabContext}
            active={!covered}
            agentRunning={inTurn}
          />
        )}
      />
    ) : null;


  const computeWorkspaceMaxRightWidth = useCallback((): number | undefined => {
    const workspaceWidth = workspaceRef.current?.clientWidth ?? 0;
    if (workspaceWidth <= 0) return undefined;
    if (workspaceWidth < RIGHT_SIDEBAR_MIN_CHAT_WIDTH + RIGHT_SIDEBAR_MIN_WIDTH) {
      return Math.max(RIGHT_SIDEBAR_MIN_WIDTH, workspaceWidth - 24);
    }
    return Math.max(0, workspaceWidth - RIGHT_SIDEBAR_MIN_CHAT_WIDTH);
  }, []);

  const handleStartRightSidebarResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const maxWidth = computeWorkspaceMaxRightWidth();
      if (rightSidebar) {
        rightSidebar.startResize(e, maxWidth);
        return;
      }
      if (isMobile) return;
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = clampRightSidebarWidth(localRightWidth, maxWidth);
      const onMove = (ev: PointerEvent) => {
        setLocalRightWidth(clampRightSidebarWidth(startWidth - (ev.clientX - startX), maxWidth));
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [computeWorkspaceMaxRightWidth, isMobile, localRightWidth, rightSidebar],
  );

  const handleResetRightSidebarWidth = useCallback(() => {
    if (rightSidebar) {
      rightSidebar.resetWidth();
    } else {
      setLocalRightWidth(RIGHT_SIDEBAR_DEFAULT_WIDTH);
    }
  }, [rightSidebar]);

  const handleRightSidebarResizerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const maxWidth = computeWorkspaceMaxRightWidth();
      if (rightSidebar) {
        rightSidebar.handleResizerKeyDown(e, maxWidth);
        return;
      }
      const next = computeNextRightSidebarWidthForKey(localRightWidth, e.key, e.shiftKey, maxWidth);
      if (next === null) return;
      e.preventDefault();
      setLocalRightWidth(next);
    },
    [computeWorkspaceMaxRightWidth, localRightWidth, rightSidebar],
  );

  const handleToggleRightSidebar = useCallback(() => {
    setRightSidebarOpen((v) => !v);
  }, [setRightSidebarOpen]);

  const handleOpenPr = useCallback(
    (prKey: string) => {
      requestPrFocus({ threadId: activeThread.id, prKey });
      setRightSidebarOpen(true);
    },
    [activeThread.id, setRightSidebarOpen],
  );

  const handleCloseRightSidebar = useCallback(() => {
    setRightSidebarOpen(false);
  }, [setRightSidebarOpen]);

  const { handleOpenFile } = helpers;
  const handleChooseAnotherModelFromError = useCallback(() => {
    setPermissionPickerOpen(false);
    setModelPickerOpen(true);
  }, [setPermissionPickerOpen, setModelPickerOpen]);
  const lastDisplayRow = displayRows[displayRows.length - 1];
  const tailTurnPolicyErrorKey =
    tailPendingSends.length === 0 &&
    lastDisplayRow?.kind === 'item' &&
    lastDisplayRow.item.kind === 'error' &&
    isTurnPermissionPolicyUnsupportedReason(lastDisplayRow.item.reason)
      ? `${activeThread.id}\u0000tail:${lastDisplayRow.item.key}`
      : null;
  const tailTurnPolicyFailedRoute = useTurnPolicyFailedRoute(
    tailTurnPolicyErrorKey,
    modelQueue.committedModelRoute,
  );
  const tailTurnPolicyRecovered =
    tailTurnPolicyErrorKey !== null &&
    modelSwitchIntent?.preparation !== 'failed' &&
    isDifferentEngineRoute(
      tailTurnPolicyFailedRoute,
      modelQueue.effectiveModelRoute,
      activeThread.executorId,
    );
  const hasActionableTailTurnPolicyError =
    tailTurnPolicyErrorKey !== null &&
    !tailTurnPolicyRecovered &&
    modelQueue.canSwitchModel &&
    !hideComposerForInteraction &&
    !taskMoveFence &&
    !inTurn &&
    !isStreaming &&
    !awaitingTurnStart &&
    !inputProjection?.error;
  const hasAlternativeEngineForTailError = useMemo(
    () =>
      hasActionableTailTurnPolicyError &&
      hasAlternativeModelForError({
        catalog: modelQueue.modelCatalog,
        selection: modelQueue.displayedModelSelection,
        currentSource: modelQueue.currentModelSource,
        currentRoute: tailTurnPolicyFailedRoute,
        localDeviceId: activeThread.executorId,
        requirement: 'different-engine',
      }),
    [
      hasActionableTailTurnPolicyError,
      modelQueue.modelCatalog,
      modelQueue.displayedModelSelection,
      modelQueue.currentModelSource,
      tailTurnPolicyFailedRoute,
      activeThread.executorId,
    ],
  );
  const onChooseAnotherModelForTailError = hasAlternativeEngineForTailError
    ? handleChooseAnotherModelFromError
    : undefined;
  const handleOpenSidebarFile = useCallback(
    (target: FilePreviewTarget) => {
      handleOpenFile(target);
      const workspaceWidth = workspaceRef.current?.clientWidth ?? 0;
      const isNarrowOverlay =
        !isMobile &&
        workspaceWidth > 0 &&
        workspaceWidth < RIGHT_SIDEBAR_MIN_CHAT_WIDTH + RIGHT_SIDEBAR_MIN_WIDTH;
      if (isNarrowOverlay) {
        setRightSidebarOpen(false);
      }
    },
    [handleOpenFile, isMobile, setRightSidebarOpen],
  );

  const rightSidebarButton = useMemo(
    () =>
      isPluginPage
        ? undefined
        : {
            open: rightSidebarOpen,
            controlsId: rightSidebarId,
            attention: rightSidebarAttention,
            shortcut: rightSidebar?.shortcutLabel,
            buttonRef: rightSidebarToggleRef,
            onToggle: handleToggleRightSidebar,
          },
    [
      handleToggleRightSidebar,
      isPluginPage,
      rightSidebar?.shortcutLabel,
      rightSidebarAttention,
      rightSidebarId,
      rightSidebarOpen,
    ],
  );

  return (
    <NaraHashLinkProvider
      onNavigateHash={deepLink.handleThreadHashNavigate}
      resolveHashHref={deepLink.resolveThreadHashHref}
    >
      <KnownPrsProvider entries={prEntries}>
      <ThreadHeader
        isMobile={isMobile}
        activeThread={activeThread}
        featureTabs={featureTabs}
        activeFeatureTab={activeFeatureTab}
        isChatTabActive={isChatTabActive}
        messages={messages}
        hasTaskMoveFence={Boolean(taskMoveFence)}
        chatSurfaceVisible={chatSurfaceVisible}
        covered={covered}
        headerTitle={headerTitle}
        leadingControl={leadingControl}
        headerExtraAction={headerExtraAction}
        rightSidebarButton={rightSidebarButton}
        prEntries={prEntries}
        onOpenPr={handleOpenPr}
        projectBadgeLabel={projectBadgeLabel}
        workspaceTools={isPluginPage ? undefined : workspaceTools}
        executorDevice={executorDevice}
        executorPresence={executorPresence}
        executorHasSyncError={executorHasSyncError}
        legacyAgentNetPromptMode={helpers.legacyAgentNetPromptMode}
        openingAgentNetSettings={helpers.openingAgentNetSettings}
        hasAgentNetSettingsTarget={Boolean(helpers.agentNetSettingsTarget)}
        onOpenAgentNetSettings={helpers.handleOpenAgentNetSettings}
        onOpenDeviceStatus={onOpenDeviceStatus}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onOpenFeatureTab={onOpenFeatureTab}
        onNewThread={onNewThread}
        onArchiveToggle={onArchiveToggle}
        archiveDisabled={archiveDisabled}
        shortcuts={headerShortcuts}
        threadSchedules={threadSchedules}
        onToggleSchedulePause={onToggleSchedulePause}
        onRunScheduleNow={onRunScheduleNow}
        onDeleteSchedule={onDeleteSchedule}
        onOpenAutomation={onOpenAutomation}
        onScheduleHydrated={onScheduleHydrated}
        tablistRef={tabStripState.tablistRef}
        tabButtonRefs={tabStripState.tabButtonRefs}
        tablistHadFocusRef={tabStripState.tablistHadFocusRef}
        tabStripRef={tabStripState.tabStrip.ref}
        tabStripEdgeClassName={tabStripState.tabStrip.edgeClassName}
        onTabStripScroll={tabStripState.tabStrip.onScroll}
        onTabKeyDown={tabStripState.handleTabKeyDown}
      />

      <div
        ref={workspaceRef}
        className={`nara-thread-workspace${rightSidebarResizing ? ' is-resizing' : ''}`}
      >
        <div
          className="nara-thread-main"
          inert={isMobile && rightSidebarOpen && !isPluginPage ? true : undefined}
        >
          {featureTabs.map((tab) => {
            if (tab.kind !== 'file' || !shownFileTabsRef.current.ids.has(tab.id)) return null;
            const isCurrent = activeFeatureTab?.id === tab.id;
            return (
              <div
                key={`${activeThread.id}:${tab.id}`}
                className="nara-feature-tab-panel"
                role="tabpanel"
                aria-label={featureTabLabel(tab, t)}
                hidden={!isCurrent}
              >
                <FileTabPreview
                  tab={tab}
                  mediaContext={fileTabContext}
                  active={isCurrent && !covered}
                  agentRunning={inTurn}
                />
              </div>
            );
          })}

          {activeFeatureTab && activeFeatureTab.kind !== 'file' && (
            <div
              className="nara-feature-tab-panel"
              role="tabpanel"
              aria-label={activeFeatureLabel ?? undefined}
            >
              {renderedFeaturePanel ?? workspacePanel ?? subagentPanel ?? (
                <div className="nara-feature-tab-empty">
                  <FeatureTabIcon kind={activeFeatureTab.kind} size={20} />
                  <div style={{ fontWeight: 500, color: 'var(--nara-fg)' }}>{activeFeatureLabel}</div>
                  <div>{t('thread.tab.unavailable')}</div>
                </div>
              )}
            </div>
          )}

          <div
            className="nara-chat-panel"
            role="tabpanel"
            hidden={!isChatTabActive}
            {...(isPluginPage ? {} : dropZone.handlers)}
          >
        {helpers.showLegacyAgentNetBanner && executorDevice && (
          <AgentNetUpgradeBanner
            mode={helpers.legacyAgentNetPromptMode}
            deviceId={executorDevice.deviceId}
            hasSettingsTarget={Boolean(helpers.agentNetSettingsTarget)}
            openingSettings={helpers.openingAgentNetSettings}
            onOpenSettings={helpers.handleOpenAgentNetSettings}
            onDismiss={onDismissAgentNetPrompt}
          />
        )}

        {!isPluginPage && (
          <WorktreeRestoreNotice
            threadId={activeThread.id}
            enabled={activeThread.executorOnline && activeThread.status === 'active'}
            onToast={onToast}
          />
        )}

        {isPluginPage ? (
          <>
            <div className="nara-plugin-page-panel">
              <McpAppCard
                pageSession
                executorId={activeThread.executorId}
                executorOnline={activeThread.executorOnline}
                sessionId={activeThread.sessionId}
                clientId="session-page"
                title={activeThread.pluginSession?.name ?? activeThread.title}
                visible={isChatTabActive && !covered}
                surfaceCovered={!chatSurfaceVisible || panelCovered}
                hasPendingInteraction={pendingInteractions.length > 0 || hasAnyBlockingInteraction}
                onPageReady={handlePluginPageReady}
                onOpenSettingsLink={helpers.handleOpenSettingsLink}
              />
            </div>
            {interactionEntries.length > 0 && (
              <ThreadInteractionDock
                threadId={activeThread.id}
                executorId={activeThread.executorId}
                executorOnline={activeThread.executorOnline}
                chatSurfaceVisible={chatSurfaceVisible}
                fileTabContext={fileTabContext}
                onOpenSettingsLink={helpers.handleOpenSettingsLink}
                interactionEntries={interactionEntries}
                activeInteractionEntry={activeInteractionEntry}
                activeInteractionReqId={activeInteractionReqId}
                resolvedInteractionIndex={resolvedInteractionIndex}
                canCollapseInteractions={canCollapseInteractions}
                activeInteractionCollapsed={activeInteractionCollapsed}
                hideComposerForInteraction={false}
                hasComposerAuxStrip={false}
                composerHasHiddenDraft={false}
                setActiveInteractionId={setActiveInteractionId}
                setInteractionsCollapsed={setInteractionsCollapsed}
                onResolveInteraction={onResolveInteraction}
                authIdentity={authIdentity}
                onOpenRemoteDesktop={
                  onOpenFeatureTab && isDesktopPlatform(executorDevice?.platform)
                    ? () => onOpenFeatureTab({ id: 'remote-desktop', kind: 'remote-desktop' })
                    : undefined
                }
                onOpenHandoffLiveView={
                  onOpenFeatureTab && isDesktopPlatform(executorDevice?.platform)
                    ? (requestId, title) => {
                        const tab = createRemoteDesktopHandoffTab(requestId, title);
                        if (tab) onOpenFeatureTab(tab);
                      }
                    : undefined
                }
              />
            )}
          </>
        ) : (
          <>
            {messageTools.wrap(<ThreadTranscriptPane
          activeThread={activeThread}
          accountScope={accountScope}
          buddyId={buddyId}
          workScope={workScope}
          isChatTabActive={isChatTabActive}
          chatSurfaceVisible={chatSurfaceVisible && !panelCovered}
          surfaceCovered={!chatSurfaceVisible || panelCovered}
          hasPendingInteraction={pendingInteractions.length > 0 || hasAnyBlockingInteraction}
          inTurn={inTurn}
          aborting={aborting}
          inputBlocked={sessionResources.blocked}
          loadingMessages={loadingMessages}
          hasMoreOlder={hasMoreOlder}
          loadingOlder={loadingOlder}
          transcriptItemsLength={transcriptItems.length}
          timelineRowsLength={timelineRows.length}
          displayRows={displayRows}
          tailPendingSends={tailPendingSends}
          startedTasksByKey={startedTasksByKey}
          generatedFilesByKey={generatedFilesByKey}
          turnChangeSetsByKey={turnChangeSetsByKey}
          turnChanges={turnChanges}
          canEnableOrcaTeam={canEnableOrcaTeam}
          orcaTeamActive={orcaTeamActive}
          onEnableOrcaTeam={onEnableOrcaTeam}
          inputProjection={inputProjection}
          expandedWorkKeys={expandedWorkKeys}
          onToggleWorkFold={toggleWorkFold}
          onToggleRelayFold={toggleRelayFold}
          threadCanDeleteMessage={threadCanDeleteMessage}
          forkingMessageClientId={forkingMessageClientId}
          hasForkHandler={Boolean(onForkMessage)}
          hasDeleteHandler={Boolean(onDeleteMessage)}
          hasOpenSenderHandler={Boolean(onOpenMessageSender)}
          hasMutateUnsentHandler={Boolean(onMutateUnsentInput)}
          onPreviewImage={setLightboxImage}
          onOpenAutomationById={onOpenAutomationById}
          onToast={onToast}
          resolveMessageSenderHome={resolveMessageSenderHome}
          onLoadWorkDetails={onLoadWorkDetails}
          workDetailsInvalidationRev={workDetailsInvalidationRev}
          trailingTurnRow={trailingTurnRow}
          recoveryLabel={recoveryLabel}
          providerGuidance={providerGuidance}
          waitingLabel={waitingLabel}
          onChooseAnotherModelForTailError={onChooseAnotherModelForTailError}
          modelQueue={modelQueue}
          queueEditor={queueEditor}
          outbox={outbox}
          offlineReason={offlineReason}
          withdrawingEdit={withdrawingEditClientId !== null}
          helpers={helpers}
          scroll={scroll}
          overlay={
            <ThreadNavLayer
              threadId={activeThread.id}
              items={transcriptItems}
              messages={messages}
              scrollRef={scroll.scrollRef}
              nearBottomRef={scroll.nearBottomRef}
              active={chatSurfaceVisible}
              online={activeThread.executorOnline}
              hasMoreOlder={hasMoreOlder}
              loadingOlder={loadingOlder}
              shortcutBindings={shortcutBindings}
              onLoadOlder={() =>
                void onLoadOlder?.({
                  beforeApply: () => scroll.captureScrollAnchor(activeThread.id, 'prepend'),
                })
              }
              onNavigateHash={deepLink.handleThreadHashNavigate}
            />
          }
        />)}

        <SessionResourceCards state={sessionResources} />

        <ThreadComposerDock
          activeThread={activeThread}
          acceptsInput={acceptsInput}
          executorPresence={executorPresence}
          inTurn={inTurn}
          isStreaming={isStreaming}
          awaitingTurnStart={awaitingTurnStart}
          canCompose={canCompose}
          composerHasInput={composerHasInput}
          isDragOver={dropZone.isDragOver}
          chatSurfaceVisible={chatSurfaceVisible}
          fileTabContext={fileTabContext}
          onOpenSettingsLink={helpers.handleOpenSettingsLink}
          interactionEntries={interactionEntries}
          activeInteractionEntry={activeInteractionEntry}
          activeInteractionReqId={activeInteractionReqId}
          resolvedInteractionIndex={resolvedInteractionIndex}
          canCollapseInteractions={canCollapseInteractions}
          activeInteractionCollapsed={activeInteractionCollapsed}
          hideComposerForInteraction={hideComposerForInteraction}
          hasComposerAuxStrip={hasComposerAuxStrip}
          composerHasHiddenDraft={composerHasHiddenDraft}
          setActiveInteractionId={setActiveInteractionId}
          setInteractionsCollapsed={setInteractionsCollapsed}
          onResolveInteraction={onResolveInteraction}
          authIdentity={authIdentity}
          onOpenRemoteDesktop={
            onOpenFeatureTab && isDesktopPlatform(executorDevice?.platform)
              ? () => onOpenFeatureTab({ id: 'remote-desktop', kind: 'remote-desktop' })
              : undefined
          }
          onOpenHandoffLiveView={
            onOpenFeatureTab && isDesktopPlatform(executorDevice?.platform)
              ? (requestId, title) => {
                  const tab = createRemoteDesktopHandoffTab(requestId, title);
                  if (tab) onOpenFeatureTab(tab);
                }
              : undefined
          }
          threadPlan={threadPlan}
          pendingCreation={pendingCreation}
          onEditPendingCreation={onEditPendingCreation}
          onRetryPendingCreation={onRetryPendingCreation}
          onDismissPendingCreation={onDismissPendingCreation}
          inputProjection={composerProjection}
          autoContinueWait={autoContinueWait}
          inputErrorText={inputErrorText}
          safetyRefusal={safetyRefusal}
          onCancelAutoContinue={onCancelAutoContinue}
          onRetryInputError={onRetryInputError}
          onClearInputError={onClearInputError}
          sendError={sendError}
          setSendError={setSendError}
          taskMoveFence={taskMoveFence}
          taskMoveDeviceName={taskMoveDeviceName}
          queuedPendingSends={queuedPendingSends}
          outbox={outbox}
          offlineReason={offlineReason}
          queuePause={queuePause}
          withdrawingEditClientId={withdrawingEditClientId}
          canWithdrawQueuedInput={Boolean(onWithdrawQueuedInput)}
          canSteerQueuedInput={Boolean(onSteerQueuedInput) && !sessionResources.blocked}
          canRemoveQueuedInput={Boolean(onRemoveQueuedInput)}
          useQueueDropdownMenu={useQueueDropdownMenu}
          queueMove={queueMove}
          onResumeQueue={onResumeQueue}
          composerBoxRef={composerBoxRef}
          composerRef={composerRef}
          fileInputRef={fileInputRef}
          onComposerPointerMove={handleComposerPointerMove}
          slash={slash}
          attachments={attachments}
          invalidatePendingSend={invalidatePendingSend}
          onPreviewImage={setLightboxImage}
          onDraftCompositionStart={() => {
            if (accountScope) {
              threadDraftSync.setImeComposing(accountScope, activeThread.id, true);
            }
          }}
          onDraftCompositionEnd={(result) => {
            const targetThreadId = activeThread.id;
            const targetScope = accountScope;
            if (!targetScope) {
              if (result.committed && activeThreadIdRef.current === targetThreadId) {
                invalidatePendingSend();
              }
              return true;
            }
            if (!result.committed) {
              threadDraftSync.cancelImeDraft(targetScope, targetThreadId);
              if (
                activeThreadIdRef.current === targetThreadId &&
                accountScopeRef.current === targetScope
              ) {
                const authoritative = threadDraftSync.getDraft(targetScope, targetThreadId).text;
                if (authoritative !== draftBridge.draftRef.current) {
                  draftBridge.applyExternalDraft(authoritative);
                }
              }
              return true;
            }
            const committed = threadDraftSync.commitImeDraftText(
              targetScope,
              targetThreadId,
              result.value,
            );
            if (
              committed &&
              activeThreadIdRef.current === targetThreadId &&
              accountScopeRef.current === targetScope
            ) {
              invalidatePendingSend();
            }
            return committed;
          }}
          onDraftChange={(nextValue, meta) => {
            const targetThreadId = activeThread.id;
            const targetScope = accountScope;
            const isCurrent =
              activeThreadIdRef.current === targetThreadId &&
              accountScopeRef.current === targetScope;
            if (meta?.composing) {
              if (targetScope) {
                const stillHeld = meta.dirty
                  ? threadDraftSync.stageImeDraftText(targetScope, targetThreadId, nextValue)
                  : threadDraftSync.clearStagedImeDraft(targetScope, targetThreadId);
                if (!stillHeld) return;
              }
              if (isCurrent) {
                draftBridge.setLocalDraft(nextValue);
              }
              return;
            }
            if (isCurrent) {
              draftBridge.setLocalDraft(nextValue);
            }
            if (isCurrent) {
              invalidatePendingSend();
            }
            if (targetScope) {
              threadDraftSync.updateDraft(targetScope, targetThreadId, {
                text: nextValue,
              });
            }
          }}
          sendMode={sendMode}
          onPlainEnterSendChange={setPlainEnterSends}
          modelSwitchIntent={modelSwitchIntent}
          liveGeneration={liveGeneration}
          telemetrySource={telemetrySource}
          recoveryProgress={recoveryProgress}
          actionButton={actionButton}
          stopButton={stopButton}
          sendTooltipId={sendTooltipId}
          sendTooltip={sendTooltip}
          onSubmit={submitDraft}
          onComposerKeyDown={handleComposerKeyDown}
          session={session}
          mentions={mentions}
          queueHold={queueHold}
          steer={{
            offered: steerable,
            ready: steerReady,
            shortcut: formatShortcutForDisplay(STEER_SHORTCUT, detectIsMac()),
            onSteer: () => void handleSubmit({ steer: true }),
          }}
          planShortcut={
            shortcutBindings?.togglePlanMode
              ? formatShortcutForDisplay(shortcutBindings.togglePlanMode, detectIsMac())
              : null
          }
          onAbort={handleAbort}
          draftBridge={draftBridge}
          queueEditor={queueEditor}
          modelQueue={modelQueue}
        />
          </>
        )}
          </div>
        </div>

        {!isPluginPage && !isMobile && (
          <ThreadRightSidebar
            id={rightSidebarId}
            isMobile={false}
            open={rightSidebarOpen}
            width={rightSidebarWidth}
            resizing={rightSidebarResizing}
            maxWidth={computeWorkspaceMaxRightWidth()}
            thread={activeThread}
            executorPresence={executorPresence}
            modelLabel={resolvedSidebarModel}
            permissionLabel={sidebarPermissionLabel}
            prEntries={prEntries}
            usage={sidebarUsage}
            files={sidebarFilesResult.files}
            omittedFileCount={sidebarFilesResult.omittedCount}
            mediaContext={filePreviewMediaContext}
            onOpenFile={handleOpenSidebarFile}
            onOpenFeatureTab={onOpenFeatureTab}
            onClose={handleCloseRightSidebar}
            onStartResize={handleStartRightSidebarResize}
            onResetWidth={handleResetRightSidebarWidth}
            onResizerKeyDown={handleRightSidebarResizerKeyDown}
            triggerRef={rightSidebarToggleRef}
          />
        )}
      </div>

      {!isPluginPage && isMobile && !covered && (
        <ThreadRightSidebar
          id={rightSidebarId}
          isMobile={true}
          open={rightSidebarOpen}
          width={rightSidebarWidth}
          resizing={false}
          thread={activeThread}
          executorPresence={executorPresence}
          modelLabel={resolvedSidebarModel}
          permissionLabel={sidebarPermissionLabel}
          prEntries={prEntries}
          usage={sidebarUsage}
          files={sidebarFilesResult.files}
          omittedFileCount={sidebarFilesResult.omittedCount}
          mediaContext={filePreviewMediaContext}
          onOpenFile={handleOpenSidebarFile}
          onClose={handleCloseRightSidebar}
          onStartResize={handleStartRightSidebarResize}
          onResetWidth={handleResetRightSidebarWidth}
          onResizerKeyDown={handleRightSidebarResizerKeyDown}
          triggerRef={rightSidebarToggleRef}
          onOpenFeatureTab={onOpenFeatureTab}
        />
      )}

      {queueEditor.openQueueMenu && acceptsInput && (
        <ThreadQueueItemMenu
          openQueueMenu={queueEditor.openQueueMenu}
          queueEditor={queueEditor}
          inputProjection={inputProjection}
          queuePause={queuePause}
          queueMove={queueMove}
          queueHold={queueHold}
          withdrawingEditClientId={withdrawingEditClientId}
          hasUploadingAttachments={attachments.hasUploading}
          hasFailedAttachments={attachments.hasFailed}
          canWithdrawQueuedInput={Boolean(onWithdrawQueuedInput)}
          canSteerQueuedInput={Boolean(onSteerQueuedInput) && !sessionResources.blocked}
          canRemoveQueuedInput={Boolean(onRemoveQueuedInput)}
        />
      )}

      {messageTools.dialog}
      {!isPluginPage && (
        <SelectionToolbar
          rootRef={scroll.scrollRef}
          scopeKey={activeThread.id}
          shortcutBindings={shortcutBindings}
          active={!covered && isChatTabActive}
          canReply={canCompose && !hideComposerForInteraction}
          onReply={helpers.handleReplyToSelection}
          onCopied={helpers.handleSelectionCopied}
        />
      )}
      <ImageLightbox target={lightboxImage} onClose={() => setLightboxImage(null)} />
      {filePreview && (() => {
        const modal = (
          <FilePreviewModal
            key={filePreview.fetchUrl}
            agentRunning={inTurn}
            target={filePreview}
            mediaContext={filePreviewMediaContext}
            onClose={() => setFilePreview(null)}
          />
        );
        return (
          <NaraHashLinkProvider
            onNavigateHash={(hash) => {
              setFilePreview(null);
              deepLink.handleThreadHashNavigate(hash);
            }}
            resolveHashHref={deepLink.resolveThreadHashHref}
          >
            {deepLink.navigateInternal ? (
              <NaraLinkNavigationProvider
                onNavigate={(target) => {
                  setFilePreview(null);
                  deepLink.navigateInternal!(target);
                }}
              >
                {modal}
              </NaraLinkNavigationProvider>
            ) : (
              modal
            )}
          </NaraHashLinkProvider>
        );
      })()}
      </KnownPrsProvider>
    </NaraHashLinkProvider>
  );
}
