import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  CircleSlash,
  Clock,
  CornerDownRight,
  FileText,
  FolderClosed,
  FolderOpen,
  Globe,
  Layers,
  Loader2,
  Monitor,
  MonitorUp,
  Paperclip,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Sparkles,
  SquarePen,
  Terminal,
  TimerOff,
  Trash2,
  X,
} from 'lucide-react';
import { isSharedTaskPeer, type UnsentInputMutation } from '@cindy/device-link';
import { api } from '../api';
import { formatModelRetryProgress, type ModelRetryProgress } from '../modelRetry';
import { AutoContinueWaitText, useAutoContinueWait } from './AutoContinueWaitLabel';
import { lazyView } from '../lazyView';
import {
  NARA_HASH_ANCHOR_JUMP_EVENT,
  doesUrlTargetThread,
  formatNaraUrl,
  parseNaraUrl,
  type NaraRoute,
  type ThreadUrlAnchorContext,
} from '../router';
import {
  NaraHashLinkProvider,
  NaraLink,
  NaraLinkNavigationProvider,
  useInternalLinkNavigator,
} from './NaraLink';
import {
  getManagedDesktopAttachmentUrl,
  type NaraSerializedAttachment,
} from '../attachments';
import {
  hasDraftContent,
  isConfirmedStreamingState,
  popStashedDraft,
  pushStashedDraft,
  removeStashedDraft,
  resolveComposerActionButton,
  type StashedComposerDraft,
} from '../composerState';
import { resolveQueuePauseState, withoutHiddenQueueItems } from '../queuePauseState';
import {
  deserializeStashedDrafts,
  serializeStashedDrafts,
  threadDraftSync,
} from '../draftSync';
import {
  isModelNameCacheStorageEvent,
  readModelNameInvalidationGenerations,
  recordRunnerMetaModelNames,
  resolveCachedModelDisplay,
  subscribeModelNameCache,
  type ModelNameInvalidationGenerations,
} from '../modelNameCache';
import {
  filterCatalogForThread,
  formatFallbackModelDisplay,
  isPluginEngineProviderId,
  matchThreadModelSelection,
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  resolveSelectedModel,
  type FallbackModelDisplay,
  type ModelPickerCatalog,
  type ModelSelectionState,
  type ThreadModelRoute,
} from '../modelPicker';
import { randomUuid } from '../net/browserCrypto';
import {
  CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE,
  INPUT_RETAINED_UNSENT_ERROR_CODE,
} from '../net/browserRuntime';
import { isUncertainDeliveryError } from '../net/tabSyncHub';
import { makeThreadKey } from '../net/threads';
import {
  captureVisibleTranscriptAnchors,
  flushThreadScrollStore,
  getThreadScrollSnapshot,
  resolveRestoredScrollTop,
  saveThreadScrollSnapshot,
  type ThreadScrollSnapshot,
} from '../threadScrollStore';
import { resolveTaskMoveFence } from '../taskMove';
import { sameRouteDivider } from '../routeDivider';
import { FallbackRouteNotice, RouteDeviceNameContext, RouteDividerRow } from './RouteDivider';
import { splitSlottedText, textSlot } from '../slottedText';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { StreamingState } from '../streamingReconcile';
import type { StatusTab } from '../router';

export type { StreamingState };
import type {
  PendingInteractionEntry,
  QueuedInputItem,
  RawMessage,
  RunScheduleNowResult,
  RunnerDevice,
  SwitchThreadModelPayload,
  SwitchThreadModelResult,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedSchedule,
  UnifiedThread,
} from '../types';
import { ThreadCrystal } from './ThreadCrystal';
import { ThreadSchedulePopover } from './ThreadSchedulePopover';
import { DeviceStatusPopover } from './DeviceStatusPopover';
import { BackgroundCommandsIndicator } from './BackgroundCommandsIndicator';
import { runnerRouteKind } from './deviceVisuals';
import { useRunnerModelCatalog } from '../useRunnerModelCatalog';
import {
  buildTranscriptItems,
  type LiveStreamingEntry,
  type LiveStreamingTool,
  type TranscriptItem,
  type TranscriptToolMedia,
  type TranscriptUserImage,
} from '../transcriptModel';
import {
  placeUnsentRows,
  unsentTimelineRow,
  visibleUnsentInputs,
  type TimelineRow,
  type UnsentTimelineRow,
} from '../unsentInputs';
import {
  findRelayFoldKeyForClientId,
  foldRelayRounds,
  isRelayFoldOpen,
  relayElementKey,
  type RelayFoldRow,
} from '../relayFold';
import {
  ACKED_PENDING_SEND_TTL_MS,
  createPendingSend,
  isPendingSendSettled,
  type PendingSend,
} from '../pendingSends';
import {
  syncTruncatedTitle,
  useQueueMove,
  type QueueMoveDirection,
} from '../queueMove';
import {
  buildTranscriptRows,
  findWorkFoldKeyForClientId,
  forgetWorkMemory,
  workMemoryKey,
  type WorkFoldChild,
} from '../turnFold';
import type { StartedTask } from '../startedTaskReceipt';
import { placeStartedTasks, startedTasksEqual } from '../startedTasks';
import { StartedTaskLinks } from './StartedTaskLinks';
import { derivePrSignal } from '../prStatus';
import { useThreadPrStatus } from '../useThreadPrStatus';
import { fileTabForTarget, resolveFilePreviewTarget, type FilePreviewTarget } from '../filePreview';
import { createSettingsLinkOpener } from '../messageLinks';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { deriveThreadPlan } from '../agentPlan';
import type { HistoryWorkReference } from '../historyView';
import { ActivityGroup, type ActivityFileLinks } from './ActivityGroup';
import { RemoteDesktopPanelBoundary } from './RemoteDesktopPanelBoundary';
import { PlanDock } from './PlanDock';
import { FilePreviewModal } from './FilePreviewModal';
import { FileGlyph, FileTabPreview } from './FilePreviewPane';
import { RelayFold } from './RelayFold';
import { TurnFold, type WorkReveal } from './TurnFold';
import { PrStatusPanel } from './PrStatusPanel';
import {
  CollapsedInteractionBar,
  InteractionCard,
  TranscriptAskUserCard,
  TranscriptPlanReviewCard,
} from './InteractionCard';
import { isWebActionableInteraction } from '../interactionQuestionModel';
import {
  THREAD_CHAT_TAB_ID,
  type ThreadFeatureTab,
  type ThreadFeatureTabKind,
} from '../threadTabs';
import { formatThreadDisplayTitle, useI18n, type MessageKey } from '../i18n';
import {
  TRANSCRIPT_TRIM_KEEP_MESSAGES,
  TRANSCRIPT_TRIM_LOAD_HYSTERESIS_PX,
  TRANSCRIPT_TRIM_MIN_MESSAGES,
  computeOlderLoadThreshold,
  isNearScrollBottom,
  resolveNextNearBottom,
  shouldTrimTranscriptToRecentWindow,
} from '../responsive';
import {
  ComposerAttachmentTray,
  ImageLightbox,
  UserMessageAttachments,
  hasDraggedFiles,
  useComposerAttachments,
  type LightboxImageTarget,
} from './ComposerAttachments';
import { isImeComposing } from './ComposerPickers';
import {
  DEFAULT_COMPOSER_SEND_MODE,
  detectIsMac,
  formatShortcutForAria,
  type ComposerSendMode,
  type ShortcutBindings,
} from '../shortcuts';
import {
  MarkdownComposer,
  useVirtualKeyboardActive,
  type MarkdownComposerHandle,
} from './MarkdownComposer';
import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import { isCompanionModelRequiredError } from '../companionModelRequired';
import {
  RichAnswerHostProvider,
  claimRichAnswerSendId,
  releaseRichAnswerSendId,
  richAnswerStillSignedIn,
  type RichAnswerHost,
} from '../richAnswerHost';
import { AssistantBody, assistantPlainText } from './AssistantBody';
import { McpAppCard } from './McpAppCard';
import { pluginNamesSignature } from '../pluginCalls';
import { MarkdownResizedContext, UserMessageMarkdown, type MarkdownMediaContext } from './MarkdownProse';
import { ToolMediaStrip } from './DesktopMediaViews';
import { MessageActionBar } from './MessageActionBar';
import { SelectionToolbar } from './SelectionToolbar';
import { AgentMessage } from './AgentMessage';
import { sameMessageSender, type MessageSender } from '@cindy/maker-shared/message-sender';
import type { MessageSenderHome } from '../orca';
import { ModelPicker } from './ModelPicker';
import { PermissionPicker } from './PermissionPicker';
import {
  DEFAULT_PERMISSION_MODE,
  getSupportedPermissionModes,
  normalizeStoredPermissionMode,
  shouldShowPermissionMenu,
  type DefaultPermissionMode,
  type SharedPermissionMode,
} from '../permissionMode';
import { buildMessageShareUrl } from '../threadContextMenuModel';
import { SlashCommandPalette } from './SlashCommandPalette';
import type { SlashCommandRange } from '../slashCommands';
import { useSlashCommands } from '../useSlashCommands';
import { useHorizontalScrollStrip } from '../useHorizontalScrollStrip';
import { useExecutorPresence } from '../executorPresence';
import type { LiveGeneration } from '../liveGeneration';
import { LiveTokenRate } from './LiveTokenRate';

const FEATURE_TAB_LABEL_KEYS: Record<ThreadFeatureTabKind, MessageKey> = {
  portal: 'thread.tab.portal',
  terminal: 'thread.tab.terminal',
  files: 'thread.tab.files',
  'remote-desktop': 'thread.tab.remoteDesktop',
  artifacts: 'thread.tab.artifacts',
  file: 'thread.tab.file',
};

/** File tabs kept drawn behind the one in front, each holding the text of its file. */
const MAX_KEPT_FILE_TABS = 6;

/** A file tab is known by its file; the other tabs by what they are. */
function featureTabLabel(tab: ThreadFeatureTab, t: (key: MessageKey) => string): string {
  return tab.title?.trim() || t(FEATURE_TAB_LABEL_KEYS[tab.kind]);
}

const PENDING_WITHDRAWAL_STORAGE_PREFIX = 'nara_pending_queue_withdrawals_v1:';
const consumedWithdrawalIds = new Set<string>();

interface ApplyWithdrawnPromptArgs {
  threadId: string;
  executorId: string;
  scope: string | undefined;
  text: string;
  attachments: readonly { file: File | null; uploaded: NaraSerializedAttachment }[];
  focusAfter?: boolean;
  fromRecovery?: boolean;
  sendClientId?: string;
  reuploadOnRestore?: boolean;
}

// Allows an unmounted ThreadView instance whose in-flight withdrawal finishes late to
// hand off the recovered prompt directly to a newly remounted ThreadView on the same thread.
let activeThreadViewApplyWithdrawn: ((opts: ApplyWithdrawnPromptArgs) => boolean) | null = null;

interface PendingQueueWithdrawalRecord {
  withdrawalId: string;
  threadId: string;
  executorId: string;
  clientId: string;
  text: string;
  attachments: NaraSerializedAttachment[];
  freshlyUploaded: NaraSerializedAttachment[];
  hadEditLock?: boolean;
  scope?: string;
  createdAt: number;
}

function pendingWithdrawalStorageKey(scope: string): string {
  return `${PENDING_WITHDRAWAL_STORAGE_PREFIX}${scope}`;
}

function loadPendingWithdrawals(scope: string | undefined): PendingQueueWithdrawalRecord[] {
  if (!scope || typeof sessionStorage === 'undefined') return [];
  try {
    const raw = sessionStorage.getItem(pendingWithdrawalStorageKey(scope));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is PendingQueueWithdrawalRecord =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as PendingQueueWithdrawalRecord).threadId === 'string' &&
          typeof (item as PendingQueueWithdrawalRecord).clientId === 'string' &&
          typeof (item as PendingQueueWithdrawalRecord).text === 'string' &&
          Array.isArray((item as PendingQueueWithdrawalRecord).attachments) &&
          Array.isArray((item as PendingQueueWithdrawalRecord).freshlyUploaded),
      )
      .map((item) => ({
        ...item,
        withdrawalId:
          typeof item.withdrawalId === 'string' && item.withdrawalId
            ? item.withdrawalId
            : `${item.threadId}::${item.clientId}::${item.createdAt}`,
      }));
  } catch {
    return [];
  }
}

function savePendingWithdrawal(record: PendingQueueWithdrawalRecord): void {
  if (!record.scope || typeof sessionStorage === 'undefined') return;
  try {
    const existing = loadPendingWithdrawals(record.scope).filter(
      (entry) => !(entry.threadId === record.threadId && entry.clientId === record.clientId),
    );
    existing.push(record);
    sessionStorage.setItem(pendingWithdrawalStorageKey(record.scope), JSON.stringify(existing));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function clearPendingWithdrawal(scope: string | undefined, threadId: string, clientId: string): void {
  if (!scope || typeof sessionStorage === 'undefined') return;
  try {
    const remaining = loadPendingWithdrawals(scope).filter(
      (entry) => !(entry.threadId === threadId && entry.clientId === clientId),
    );
    if (remaining.length === 0) {
      sessionStorage.removeItem(pendingWithdrawalStorageKey(scope));
    } else {
      sessionStorage.setItem(pendingWithdrawalStorageKey(scope), JSON.stringify(remaining));
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

/**
 * Coordinates single-shot consumption of a queued-prompt withdrawal across mounted and
 * unmounted ThreadView instances so a remounted recovery check and a late original RPC
 * completion can never apply the same withdrawn prompt twice, even if sessionStorage is
 * unavailable or full.
 */
function claimWithdrawalConsumption(
  scope: string | undefined,
  threadId: string,
  clientId: string,
  withdrawalId: string,
): boolean {
  if (consumedWithdrawalIds.has(withdrawalId)) return false;
  consumedWithdrawalIds.add(withdrawalId);
  clearPendingWithdrawal(scope, threadId, clientId);
  return true;
}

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

export const preloadRemoteDesktopPane = RemoteDesktopPane.preload;
export const isRemoteDesktopPaneLoaded = RemoteDesktopPane.isLoaded;

/**
 * Computers have a screen to show; phones, tablets and browsers do not offer theirs. A computer
 * whose system is not known yet is listed as `desktop`.
 */
function isDesktopPlatform(platform: string | undefined): boolean {
  return (
    platform === 'darwin' || platform === 'win32' || platform === 'linux' || platform === 'desktop'
  );
}

function TaskMoveDividerRow({ item }: { item: Extract<TranscriptItem, { kind: 'task_move' }> }) {
  const { t } = useI18n();
  const pillRef = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const other = t('thread.taskMoveAnotherComputer');
  const devices = [item.divider.from ?? other, item.divider.to ?? other];
  const label = t('thread.taskMoveDivider', { from: devices[0], to: devices[1] });
  const labelParts = splitSlottedText(t('thread.taskMoveDivider', { from: textSlot(0), to: textSlot(1) }), devices);
  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (!pill || expanded) return;
    const measure = () => {
      const nodes = pill.querySelectorAll<HTMLElement>('.nara-task-move-divider-label, .nara-task-move-divider-device');
      setTruncated([...nodes].some((node) => node.scrollWidth > node.clientWidth));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [expanded, label]);
  const parts = labelParts.map((part, index) => (
    <span key={index} className={part.slot === null ? undefined : 'nara-task-move-divider-device'}>
      {part.text}
    </span>
  ));
  const disclosable = truncated || expanded;
  return (
    <div
      className="nara-task-move-divider"
      role={disclosable ? undefined : 'separator'}
      aria-label={disclosable ? undefined : label}
      data-transcript-key={item.key}
    >
      <span ref={pillRef} className="nara-task-move-divider-pill">
        <MonitorUp size={12} strokeWidth={1.9} aria-hidden="true" />
        {disclosable ? (
          <button
            type="button"
            className={`nara-task-move-divider-label${expanded ? ' is-expanded' : ''}`}
            title={label}
            aria-label={label}
            aria-expanded={expanded}
            onClick={() => setExpanded((open) => !open)}
          >
            {parts}
          </button>
        ) : (
          <span className="nara-task-move-divider-label">{parts}</span>
        )}
      </span>
      {item.divider.model && (
        <span className="nara-task-move-divider-note">{t('thread.taskMoveModelChanged', item.divider.model)}</span>
      )}
    </div>
  );
}

function FeatureTabIcon({ kind, size = 12 }: { kind: ThreadFeatureTabKind; size?: number }) {
  const style = { color: 'var(--nara-fg-muted)', flexShrink: 0 } as const;
  switch (kind) {
    case 'portal':
      return <Globe size={size} style={style} />;
    case 'terminal':
      return <Terminal size={size} style={style} />;
    case 'files':
      return <FolderOpen size={size} style={style} />;
    case 'remote-desktop':
      return <Monitor size={size} style={style} />;
    case 'artifacts':
      return <Layers size={size} style={style} />;
    case 'file':
      return <FileText size={size} style={style} />;
  }
}

/**
 * Identity of a reply for the entries a viewer makes in its components. The transcript gives a
 * live row and its saved row the same one; a live reply whose message id the device has not
 * announced yet is kept apart from other live replies by when it started.
 */
function answerStateKey(item: Extract<TranscriptItem, { kind: 'assistant' }>): string {
  return item.stateKey ?? (item.isLive ? `live:${item.createdAtMs ?? ''}` : item.key);
}

const SENDER_HOME_FIELDS = [
  'executorId',
  'executorOnline',
  'workingDir',
  'projectDir',
  'sessionId',
  'remoteHostId',
] as const;

function sameTranscriptImages(
  a: readonly TranscriptUserImage[] | undefined,
  b: readonly TranscriptUserImage[] | undefined,
): boolean {
  const imgsA = a ?? [];
  const imgsB = b ?? [];
  if (imgsA.length !== imgsB.length) return false;
  return imgsA.every((ia, i) => {
    const ib = imgsB[i]!;
    return (
      ia.url === ib.url &&
      ia.name === ib.name &&
      ia.mimeType === ib.mimeType &&
      ia.size === ib.size &&
      ia.sha256 === ib.sha256
    );
  });
}

function sameSenderHome(a: MessageSenderHome | undefined, b: MessageSenderHome | undefined): boolean {
  return a === b || (!!a && !!b && SENDER_HOME_FIELDS.every((field) => a[field] === b[field]));
}

export const TranscriptItemRow = memo(
  function TranscriptItemRow({
    item,
    executorId,
    executorOnline,
    workingDir,
    projectDir,
    sessionId,
    remoteHostId,
    visible,
    inFold = false,
    headless = false,
    reveal,
    streaming = false,
    showActionBar = false,
    alwaysShowActionBar = false,
    canFork = false,
    canDelete = false,
    deleteBlocked = false,
    forking = false,
    copyLinkText,
    onFork,
    onDelete,
    onCopiedLink,
    onPreviewImage,
    onOpenFile,
    onOpenSettingsLink,
    onOpenAutomationById,
    onOpenSender,
    senderHome,
    startedTasks,
    onLoadWorkDetails,
    workDetailsInvalidationRev,
  }: {
    item: TranscriptItem;
    executorId: string;
    executorOnline: boolean;
    workingDir?: string | null;
    projectDir?: string | null;
    sessionId?: string | null;
    remoteHostId?: string | null;
    visible: boolean;
    /** Inside a work fold, which shows what its steps produced once for all of them. */
    inFold?: boolean;
    /** Live steps under a running work fold, which already heads them. */
    headless?: boolean;
    /** The fold's rhythm strip asked for this group of steps; a new `nonce` opens and shows it. */
    reveal?: WorkReveal;
    /** This assistant reply may still receive text. */
    streaming?: boolean;
    showActionBar?: boolean;
    alwaysShowActionBar?: boolean;
    canFork?: boolean;
    canDelete?: boolean;
    deleteBlocked?: boolean;
    forking?: boolean;
    copyLinkText?: string;
    onFork?: (messageClientId: string, draftText?: string) => void;
    onDelete?: (messageClientId: string) => void;
    onCopiedLink?: (ok: boolean) => void;
    onPreviewImage: (target: LightboxImageTarget) => void;
    onOpenFile?: (target: FilePreviewTarget) => void;
    onOpenSettingsLink?: (target: SettingsNavigationTarget) => Promise<void>;
    onOpenAutomationById?: (executorId: string, scheduleId: string) => void;
    onOpenSender?: (sender: MessageSender) => void;
    /** Where the files this row names are read, when not where the thread runs. */
    senderHome?: MessageSenderHome;
    startedTasks?: readonly StartedTask[];
    onLoadWorkDetails?: (
      ref: HistoryWorkReference & { revision?: string },
      opts?: { signal?: AbortSignal; after?: string },
    ) => Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }>;
    workDetailsInvalidationRev?: number;
  }) {
    const { t } = useI18n();
    const fileLinks = useMemo<ActivityFileLinks | undefined>(
      () =>
        onOpenFile && executorId
          ? {
              resolve: (filePath) =>
                resolveFilePreviewTarget(filePath, {
                  executorId,
                  executorOnline,
                  workingDir,
                  projectDir,
                  sessionId,
                  remoteHostId,
                }),
              online: executorOnline,
              open: onOpenFile,
            }
          : undefined,
      [onOpenFile, executorId, executorOnline, workingDir, projectDir, sessionId, remoteHostId],
    );
    if (item.kind === 'user') {
      const hasAttachments = Boolean(item.images?.length || item.files?.length);
      const origin = item.automationOrigin;
      const originLabel = origin
        ? origin.scheduleName
          ? t('automations.thread.originNamed', { name: origin.scheduleName })
          : t('automations.thread.originLabel')
        : null;
      const clientId = item.clientId;
      const attachments = hasAttachments ? (
        <UserMessageAttachments
          images={item.images}
          files={item.files}
          executorId={executorId}
          executorOnline={executorOnline}
          workingDir={workingDir}
          projectDir={projectDir}
          sessionId={sessionId}
          remoteHostId={remoteHostId}
          cacheScope={item.key}
          visible={visible}
          onPreviewImage={onPreviewImage}
        />
      ) : null;
      const sender = item.sender;
      const fallbackNotice = item.fallbackRoute ? <FallbackRouteNotice route={item.fallbackRoute} /> : null;
      const actionBar = showActionBar ? (
        <MessageActionBar
          align={sender ? 'left' : 'right'}
          copyText={item.text}
          copyLinkText={copyLinkText}
          createdAtMs={item.createdAtMs}
          executorOnline={executorOnline}
          deleteBlocked={deleteBlocked}
          forking={forking}
          onFork={
            canFork && clientId && onFork
              ? // A fork continues from the viewer's own words; an agent's are not theirs to resend.
                () => onFork(clientId, sender ? undefined : item.text || undefined)
              : undefined
          }
          onDelete={canDelete && clientId && onDelete ? () => onDelete(clientId) : undefined}
          onCopiedLink={onCopiedLink}
        />
      ) : null;
      if (sender) {
        return (
          <AgentMessage
            itemKey={item.key}
            clientId={clientId}
            sender={sender}
            text={item.text}
            mediaContext={{
              // A sender elsewhere has its files read there, never here under the same path.
              executorId: senderHome?.executorId ?? executorId,
              executorOnline: senderHome ? senderHome.executorOnline : executorOnline,
              workingDir: senderHome ? senderHome.workingDir : workingDir,
              projectDir: senderHome ? senderHome.projectDir : projectDir,
              sessionId: senderHome ? senderHome.sessionId : sessionId,
              remoteHostId: senderHome ? senderHome.remoteHostId : remoteHostId,
              visible,
              cacheScope: item.key,
              onPreviewImage,
              onPreviewFile: !senderHome || senderHome.executorId === executorId ? onOpenFile : undefined,
              onOpenSettingsLink,
            }}
            attachments={
              fallbackNotice ? (
                <>
                  {fallbackNotice}
                  {attachments}
                </>
              ) : (
                attachments
              )
            }
            onOpen={
              onOpenSender && sender.kind !== 'workers' && sender.sessionId
                ? () => onOpenSender(sender)
                : undefined
            }
          >
            {actionBar}
          </AgentMessage>
        );
      }
      return (
        <div
          className={`nara-msg-user-row ${origin && originLabel ? 'has-origin' : ''}`}
          data-transcript-key={item.key}
          data-message-client-id={clientId}
        >
          {origin && originLabel && (
            <div className="nara-msg-origin-row">
              {origin.scheduleId && onOpenAutomationById ? (
                <button
                  type="button"
                  className="nara-msg-origin-chip is-interactive"
                  onClick={() => onOpenAutomationById(executorId, origin.scheduleId!)}
                  title={t('automations.action.openDetail')}
                >
                  <Clock size={11} strokeWidth={1.9} />
                  <span>{originLabel}</span>
                </button>
              ) : (
                <span className="nara-msg-origin-chip">
                  <Clock size={11} strokeWidth={1.9} />
                  <span>{originLabel}</span>
                </span>
              )}
            </div>
          )}
          {fallbackNotice}
          <div className={`nara-msg-user-bubble ${hasAttachments ? 'has-attachments' : ''}`}>
            {attachments}
            {item.text && (
              <div className="nara-msg-user-text">
                <UserMessageMarkdown text={item.text} />
              </div>
            )}
          </div>
          {actionBar}
        </div>
      );
    }
    if (item.kind === 'activity') {
      const mediaContext = {
        executorId,
        executorOnline,
        workingDir,
        projectDir,
        sessionId,
        remoteHostId,
      };
      return (
        <div data-transcript-key={item.key}>
          <ActivityGroup
            steps={item.steps}
            running={item.running}
            startedAtMs={item.startedAtMs}
            durationMs={item.durationMs}
            visible={visible}
            deferredWork={item.deferredWork}
            onLoadWorkDetails={onLoadWorkDetails}
            detailsInvalidationRev={workDetailsInvalidationRev}
            renderHydratedMedia={(hydratedMedia, cacheScope) => (
              <ToolMediaStrip
                media={hydratedMedia}
                mediaContext={mediaContext}
                visible={visible}
                cacheScope={cacheScope}
                onPreviewImage={onPreviewImage}
              />
            )}
            headless={headless}
            fileLinks={fileLinks}
            rhythmKey={workMemoryKey(makeThreadKey(executorId, sessionId ?? ''), item.key)}
            reveal={reveal}
          />
          {!inFold && item.media && item.media.length > 0 && (
            <ToolMediaStrip
              media={item.media}
              mediaContext={mediaContext}
              visible={visible}
              cacheScope={item.key}
              onPreviewImage={onPreviewImage}
            />
          )}
        </div>
      );
    }
    if (item.kind === 'error') {
      return (
        <div className="nara-msg-error" data-transcript-key={item.key}>
          {isCompanionModelRequiredError(item.text) ? t('thread.companionModelRequired') : item.text}
        </div>
      );
    }
    if (item.kind === 'ask_user') {
      return (
        <div
          className="nara-tcard-anchor"
          data-transcript-key={item.key}
          data-message-client-id={item.answerClientId}
        >
          <TranscriptAskUserCard
            classification={item.classification}
            mediaContext={{
              executorId,
              executorOnline,
              workingDir,
              projectDir,
              sessionId,
              remoteHostId,
              visible,
              cacheScope: item.key,
              onPreviewImage,
              onPreviewFile: onOpenFile,
              onOpenSettingsLink,
            }}
            attachments={
              item.images && (
                <UserMessageAttachments
                  images={item.images}
                  executorId={executorId}
                  executorOnline={executorOnline}
                  workingDir={workingDir}
                  projectDir={projectDir}
                  sessionId={sessionId}
                  remoteHostId={remoteHostId}
                  cacheScope={item.key}
                  visible={visible}
                  onPreviewImage={onPreviewImage}
                />
              )
            }
          />
        </div>
      );
    }
    if (item.kind === 'task_move') {
      return <TaskMoveDividerRow item={item} />;
    }
    if (item.kind === 'route_divider') {
      return (
        <RouteDividerRow
          itemKey={item.key}
          clientId={item.clientId}
          collapsedClientIds={item.collapsedClientIds}
          divider={item.divider}
        />
      );
    }
    if (item.kind === 'plan_review') {
      return (
        <div data-transcript-key={item.key}>
          <TranscriptPlanReviewCard
            status={item.status}
            plan={item.plan}
            planFilePath={item.planFilePath}
            feedback={item.feedback}
          />
        </div>
      );
    }
    if (item.kind === 'mcp_app') {
      return (
        <div className="nara-tcard-anchor" data-transcript-key={item.key} data-message-client-id={item.clientId}>
          <McpAppCard app={item.app} />
        </div>
      );
    }
    const clientId = item.clientId;
    return (
      <div
        className={`nara-msg-assistant ${item.failedAttempt ? 'is-failed-attempt' : ''}`}
        data-transcript-key={item.key}
        data-message-client-id={clientId}
      >
        {item.failedAttempt && (
          <div className="nara-msg-failed-attempt">
            <CircleSlash size={12} aria-hidden="true" />
            <span>{t('thread.activity.verb.failedAttempt')}</span>
          </div>
        )}
        <AssistantBody
          text={item.text}
          streaming={streaming || Boolean(item.isLive)}
          messageKey={answerStateKey(item)}
          mediaContext={{
            executorId,
            executorOnline,
            workingDir,
            projectDir,
            sessionId,
            remoteHostId,
            visible,
            cacheScope: item.key,
            onPreviewImage,
            onPreviewFile: onOpenFile,
            onOpenSettingsLink,
          }}
        />
        {startedTasks && <StartedTaskLinks tasks={startedTasks} executorId={executorId} />}
        {showActionBar && (
          <MessageActionBar
            align="left"
            copyText={assistantPlainText(item.text)}
            copyLinkText={copyLinkText}
            createdAtMs={item.createdAtMs}
            usage={item.usage}
            alwaysVisible={alwaysShowActionBar}
            executorOnline={executorOnline}
            deleteBlocked={deleteBlocked}
            forking={forking}
            onFork={canFork && clientId && onFork ? () => onFork(clientId) : undefined}
            onDelete={canDelete && clientId && onDelete ? () => onDelete(clientId) : undefined}
            onCopiedLink={onCopiedLink}
          />
        )}
      </div>
    );
  },
  (prev, next) => {
    if (
      prev.executorId !== next.executorId ||
      prev.executorOnline !== next.executorOnline ||
      prev.workingDir !== next.workingDir ||
      prev.projectDir !== next.projectDir ||
      prev.sessionId !== next.sessionId ||
      prev.remoteHostId !== next.remoteHostId ||
      prev.visible !== next.visible ||
      prev.inFold !== next.inFold ||
      prev.headless !== next.headless ||
      prev.reveal?.nonce !== next.reveal?.nonce ||
      prev.streaming !== next.streaming ||
      prev.showActionBar !== next.showActionBar ||
      prev.alwaysShowActionBar !== next.alwaysShowActionBar ||
      prev.canFork !== next.canFork ||
      prev.canDelete !== next.canDelete ||
      prev.deleteBlocked !== next.deleteBlocked ||
      prev.forking !== next.forking ||
      prev.copyLinkText !== next.copyLinkText ||
      prev.onFork !== next.onFork ||
      prev.onDelete !== next.onDelete ||
      prev.onCopiedLink !== next.onCopiedLink ||
      prev.onPreviewImage !== next.onPreviewImage ||
      prev.onOpenFile !== next.onOpenFile ||
      prev.onOpenSettingsLink !== next.onOpenSettingsLink ||
      prev.onOpenAutomationById !== next.onOpenAutomationById ||
      prev.onOpenSender !== next.onOpenSender ||
      !sameSenderHome(prev.senderHome, next.senderHome) ||
      !startedTasksEqual(prev.startedTasks, next.startedTasks) ||
      prev.onLoadWorkDetails !== next.onLoadWorkDetails ||
      prev.workDetailsInvalidationRev !== next.workDetailsInvalidationRev
    ) {
      return false;
    }
    const a = prev.item;
    const b = next.item;
    if (a === b) return true;
    if (a.kind !== b.kind || a.key !== b.key) return false;
    if (a.kind === 'assistant' && b.kind === 'assistant') {
      return (
        a.text === b.text &&
        a.clientId === b.clientId &&
        a.createdAtMs === b.createdAtMs &&
        a.isLive === b.isLive &&
        a.failedAttempt === b.failedAttempt &&
        a.stateKey === b.stateKey &&
        a.usage?.money?.amount === b.usage?.money?.amount &&
        a.usage?.money?.currency === b.usage?.money?.currency &&
        a.usage?.money?.kind === b.usage?.money?.kind &&
        a.usage?.isEstimate === b.usage?.isEstimate &&
        a.usage?.isUserTurnTotal === b.usage?.isUserTurnTotal &&
        a.usage?.aggregated === b.usage?.aggregated &&
        a.usage?.totalTokens === b.usage?.totalTokens &&
        a.usage?.inputTokens === b.usage?.inputTokens &&
        a.usage?.outputTokens === b.usage?.outputTokens &&
        a.usage?.cacheReadTokens === b.usage?.cacheReadTokens &&
        a.usage?.cacheCreateTokens === b.usage?.cacheCreateTokens &&
        a.usage?.rawDetails === b.usage?.rawDetails
      );
    }
    if (a.kind === 'error' && b.kind === 'error') return a.text === b.text;
    if (a.kind === 'mcp_app' && b.kind === 'mcp_app') {
      return a.clientId === b.clientId && JSON.stringify(a.app) === JSON.stringify(b.app);
    }
    if (a.kind === 'route_divider' && b.kind === 'route_divider') {
      return (
        a.clientId === b.clientId &&
        a.collapsedClientIds?.join('\n') === b.collapsedClientIds?.join('\n') &&
        sameRouteDivider(a.divider, b.divider)
      );
    }
    if (a.kind === 'task_move' && b.kind === 'task_move') {
      return (
        a.divider.from === b.divider.from &&
        a.divider.to === b.divider.to &&
        a.divider.model?.from === b.divider.model?.from &&
        a.divider.model?.to === b.divider.model?.to
      );
    }
    if (a.kind === 'plan_review' && b.kind === 'plan_review') {
      return (
        a.requestId === b.requestId &&
        a.status === b.status &&
        a.plan === b.plan &&
        a.planFilePath === b.planFilePath &&
        a.feedback === b.feedback
      );
    }
    if (a.kind === 'ask_user' && b.kind === 'ask_user') {
      if (
        a.requestId !== b.requestId ||
        a.answerClientId !== b.answerClientId ||
        !sameTranscriptImages(a.images, b.images) ||
        a.classification.kind !== b.classification.kind ||
        a.classification.withdrawalReason !== b.classification.withdrawalReason ||
        a.classification.items.length !== b.classification.items.length
      ) {
        return false;
      }
      for (let i = 0; i < a.classification.items.length; i += 1) {
        const ia = a.classification.items[i]!;
        const ib = b.classification.items[i]!;
        if (
          ia.key !== ib.key ||
          ia.status !== ib.status ||
          ia.question.question !== ib.question.question ||
          ia.answerItems.length !== ib.answerItems.length ||
          ia.answerItems.some((ans, j) => ans !== ib.answerItems[j])
        ) {
          return false;
        }
      }
      return true;
    }
    if (a.kind === 'user' && b.kind === 'user') {
      if (a.text !== b.text || a.clientId !== b.clientId || a.createdAtMs !== b.createdAtMs) {
        return false;
      }
      if (!sameMessageSender(a.sender, b.sender)) return false;
      if (JSON.stringify(a.fallbackRoute ?? null) !== JSON.stringify(b.fallbackRoute ?? null)) return false;
      if (
        a.automationOrigin?.scheduleId !== b.automationOrigin?.scheduleId ||
        a.automationOrigin?.scheduleName !== b.automationOrigin?.scheduleName
      ) {
        return false;
      }
      if (!sameTranscriptImages(a.images, b.images)) return false;
      const filesA = a.files ?? [];
      const filesB = b.files ?? [];
      if (filesA.length !== filesB.length) return false;
      for (let i = 0; i < filesA.length; i += 1) {
        const fa = filesA[i]!;
        const fb = filesB[i]!;
        if (
          fa.path !== fb.path ||
          fa.name !== fb.name ||
          fa.size !== fb.size ||
          fa.sha256 !== fb.sha256
        ) {
          return false;
        }
      }
      return true;
    }
    if (a.kind === 'activity' && b.kind === 'activity') {
      if (
        a.running !== b.running ||
        a.startedAtMs !== b.startedAtMs ||
        a.durationMs !== b.durationMs ||
        a.deferredWork?.key !== b.deferredWork?.key ||
        a.deferredWork?.summary.revision !== b.deferredWork?.summary.revision ||
        a.deferredWork?.summary.toolCount !== b.deferredWork?.summary.toolCount ||
        pluginNamesSignature(a.deferredWork?.pluginNames) !== pluginNamesSignature(b.deferredWork?.pluginNames) ||
        a.steps.length !== b.steps.length
      ) {
        return false;
      }
      for (let i = 0; i < a.steps.length; i += 1) {
        const sa = a.steps[i]!;
        const sb = b.steps[i]!;
        if (
          sa.id !== sb.id ||
          sa.category !== sb.category ||
          sa.verb !== sb.verb ||
          sa.verbKey !== sb.verbKey ||
          sa.target !== sb.target ||
          sa.monoTarget !== sb.monoTarget ||
          sa.filePath !== sb.filePath ||
          sa.toolUseId !== sb.toolUseId ||
          sa.running !== sb.running ||
          sa.inputText !== sb.inputText ||
          sa.outputText !== sb.outputText ||
          sa.isError !== sb.isError
        ) {
          return false;
        }
      }
      const mediaA = a.media ?? [];
      const mediaB = b.media ?? [];
      if (mediaA.length !== mediaB.length) return false;
      for (let i = 0; i < mediaA.length; i += 1) {
        const ma = mediaA[i]!;
        const mb = mediaB[i]!;
        if (ma.kind !== mb.kind || ma.url !== mb.url || ma.name !== mb.name) {
          return false;
        }
      }
      return true;
    }
    return false;
  },
);

const EMPTY_STASHED_DRAFTS: readonly StashedComposerDraft[] = [];
const NO_PENDING_INTERACTIONS: PendingInteractionEntry[] = [];
const NO_KNOWN_DEVICES: readonly RunnerDevice[] = [];
const MAX_AUTO_BACKFILL_PAGES = 5;
/** Allow deeper bounded auto-backfill while collapsed tool blocks still leave the viewport unfilled. */
const MAX_UNFILLED_VIEWPORT_AUTO_BACKFILL_PAGES = 15;
const MAX_FAILED_AUTO_RETRIES = 3;
const OLDER_RETRY_COOLDOWN_MS = 5_000;
const TOUCH_PULL_OLDER_THRESHOLD_PX = 18;
const MAX_RESTORE_OLDER_PAGES = 8;
const SCROLL_ANCHOR_SETTLE_MS = 150;

export function ThreadView({
  accountScope = '',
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
  inTurn,
  modelRetry = null,
  liveGeneration = null,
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
  defaultPermissionMode = DEFAULT_PERMISSION_MODE,
  isMobile = false,
  embedded = false,
  urlAnchorContext,
  covered = false,
  panelCovered = false,
  chatHidden = false,
  leadingControl,
  headerExtraAction,
  executorDevice = null,
  knownDevices = NO_KNOWN_DEVICES,
  executorHasSyncError = false,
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
  onToast,
}: {
  accountScope?: string;
  featureTabs: readonly ThreadFeatureTab[];
  activeTabId: string;
  activeThread: UnifiedThread;
  messages: RawMessage[];
  streaming: StreamingState;
  pendingInteractions: PendingInteractionEntry[];
  pendingInteractionsKnown?: boolean;
  inputProjection?: ThreadInputProjection | null;
  modelSwitchIntent?: ThreadModelSwitchIntent | null;
  pendingCreation?: PendingThreadCreation | null;
  inTurn: boolean;
  modelRetry?: ModelRetryProgress | null;
  liveGeneration?: LiveGeneration | null;
  awaitingTurnStart?: boolean;
  loadingMessages: boolean;
  historyFresh?: boolean;
  hasMoreOlder?: boolean;
  loadingOlder?: boolean;
  canLoadOlderRemote?: boolean;
  onLoadOlder?: (opts?: { beforeApply?: () => void }) => Promise<{
    loadedCount: number;
    hasMoreOlder: boolean;
    cacheExhaustedOffline?: boolean;
    failed?: boolean;
  }>;
  onLoadWorkDetails?: (
    ref: HistoryWorkReference & { revision?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ) => Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }>;
  workDetailsInvalidationRev?: number;
  onTrimToRecentWindow?: () => void;
  onRegisterScrollAnchorCapture?: (capture: (() => void) | null) => void;
  shortcuts: {
    newThread?: string;
    sendMessage: string;
    closeTab: string;
  };
  shortcutBindings?: ShortcutBindings;
  sendMode?: ComposerSendMode;
  defaultPermissionMode?: DefaultPermissionMode;
  isMobile?: boolean;
  embedded?: boolean;
  urlAnchorContext?: ThreadUrlAnchorContext;
  covered?: boolean;
  panelCovered?: boolean;
  chatHidden?: boolean;
  leadingControl?: ReactNode;
  headerExtraAction?: ReactNode;
  /** Live record of the device running this thread, for the header device card. */
  executorDevice?: RunnerDevice | null;
  knownDevices?: readonly RunnerDevice[];
  executorHasSyncError?: boolean;
  onOpenDeviceStatus?: (tab: StatusTab) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  /**
   * Opens a tab beside the conversation, or shows the one already open. Without it this thread has
   * no tab bar of its own and a file opens over the conversation instead.
   */
  onOpenFeatureTab?: (tab: ThreadFeatureTab) => void;
  onNewThread?: () => void;
  onSwitchModel?: (
    threadId: string,
    payload: SwitchThreadModelPayload,
  ) => Promise<SwitchThreadModelResult>;
  onSetPermissionMode?: (threadId: string, mode: SharedPermissionMode) => Promise<void>;
  renderFeatureTab?: (tab: ThreadFeatureTab, thread: UnifiedThread) => ReactNode;
  onSend: (
    text: string,
    mode: 'send' | 'steer' | 'enqueue',
    attachments?: readonly NaraSerializedAttachment[],
    opts?: { clientId?: string; slashCommandRanges?: readonly SlashCommandRange[] },
  ) => Promise<void>;
  onAbort: () => Promise<void>;
  onResumeQueue?: () => Promise<void>;
  onRetryInputError?: (confirmedRecoveryClientId: string | null) => Promise<void>;
  onClearInputError?: () => Promise<void>;
  onCancelAutoContinue?: () => Promise<void>;
  onRemoveQueuedInput?: (clientId: string) => Promise<void>;
  onMoveQueuedInput?: (
    clientId: string,
    anchorId: string,
    direction: QueueMoveDirection,
  ) => Promise<void>;
  onMutateUnsentInput?: (mutation: UnsentInputMutation) => Promise<void>;
  onWithdrawQueuedInput?: (
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean },
  ) => Promise<{ removed: boolean; inputProjection: ThreadInputProjection | null }>;
  onGetQueuedInputReceipt?: (
    threadId: string,
    clientId: string,
    opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
  ) => Promise<{
    state: 'removed' | 'accepted' | 'pending' | 'unknown';
    inputProjection: ThreadInputProjection | null;
  }>;
  onSetQueuedInputEditLock?: (
    threadId: string,
    clientId: string,
    locked: boolean,
  ) => Promise<ThreadInputProjection | null>;
  onSteerQueuedInput?: (item: QueuedInputItem) => Promise<boolean>;
  onEditPendingCreation?: () => void;
  onRetryPendingCreation?: () => void;
  onDismissPendingCreation?: () => void;
  onArchiveToggle: () => Promise<void>;
  /** Archiving is not possible right now; the action stays in place, disabled. */
  archiveDisabled?: boolean;
  onResolveInteraction: (requestId: string, decision: unknown) => Promise<void>;
  threadSchedules?: readonly UnifiedSchedule[];
  onToggleSchedulePause?: (schedule: UnifiedSchedule) => Promise<void>;
  onRunScheduleNow?: (schedule: UnifiedSchedule) => Promise<RunScheduleNowResult>;
  onDeleteSchedule?: (schedule: UnifiedSchedule) => Promise<void>;
  onOpenAutomation?: (schedule: UnifiedSchedule) => void;
  onOpenAutomationById?: (executorId: string, scheduleId: string) => void;
  /** Opens the thread of the agent that sent a message into this one. */
  onOpenMessageSender?: (thread: UnifiedThread, sender: MessageSender) => void;
  resolveMessageSenderHome?: (
    thread: UnifiedThread,
    sender: MessageSender,
  ) => MessageSenderHome | undefined;
  onScheduleHydrated?: (schedule: UnifiedSchedule) => void;
  buddyId?: string | null;
  forkingMessageClientId?: string | null;
  onForkMessage?: (thread: UnifiedThread, messageClientId: string, draftText?: string) => void;
  onDeleteMessage?: (thread: UnifiedThread, messageClientId: string) => void;
  onLoadMessageAroundClientId?: (
    threadId: string,
    messageClientId: string,
  ) => Promise<'found' | 'more' | 'exhausted'>;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t, tp } = useI18n();
  const taskMoveFence = useMemo(
    () => resolveTaskMoveFence(activeThread.taskMove, knownDevices),
    [activeThread.taskMove, knownDevices],
  );
  const taskMoveDeviceName = taskMoveFence?.deviceName ?? t('thread.taskMoveAnotherComputer');
  const acceptsInput = activeThread.executorOnline && !taskMoveFence;
  const resolvedPresence = useExecutorPresence()(activeThread.executorId, activeThread.executorOnline);
  const executorPresence = activeThread.orcaWorkerState === 'unreachable' ? 'offline' : resolvedPresence;
  const pendingInteractions = taskMoveFence ? NO_PENDING_INTERACTIONS : pendingInteractionsProp;
  const onSend: typeof onSendProp = taskMoveFence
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
  const uncertainUnsentErrorRef = useRef<
    (UnsentInputMutation & { threadId: string; message: string }) | null
  >(null);
  const onResumeQueue = taskMoveFence ? undefined : onResumeQueueProp;
  const onRetryInputError = taskMoveFence ? undefined : onRetryInputErrorProp;
  const onWithdrawQueuedInput = taskMoveFence ? undefined : onWithdrawQueuedInputProp;
  const onSteerQueuedInput = taskMoveFence ? undefined : onSteerQueuedInputProp;
  const onClearInputError = taskMoveFence ? undefined : onClearInputErrorProp;
  const onCancelAutoContinue = taskMoveFence ? undefined : onCancelAutoContinueProp;
  const onRemoveQueuedInput = taskMoveFence ? undefined : onRemoveQueuedInputProp;
  const onMoveQueuedInput = taskMoveFence ? undefined : onMoveQueuedInputProp;
  const onMutateUnsentInput = taskMoveFence ? undefined : onMutateUnsentInputProp;
  const [draft, setDraft] = useState(() =>
    accountScope ? threadDraftSync.getDraft(accountScope, activeThread.id).text : '',
  );
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const accountScopeRef = useRef(accountScope);
  accountScopeRef.current = accountScope;
  const lastSyncedAttachmentsKeyRef = useRef('');
  const suppressAttachmentsSyncRef = useRef(true);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const inFlightSubmissionRef = useRef<{
    scope: string | undefined;
    threadId: string;
    clientId: string;
    text: string;
    attachmentsKey: string;
  } | null>(null);
  const isInFlightSubmission = (
    scope: string | undefined,
    threadId: string,
    synced: { text: string; attachments: readonly NaraSerializedAttachment[] },
  ) => {
    const inFlight = inFlightSubmissionRef.current;
    return Boolean(
      inFlight &&
        inFlight.scope === scope &&
        inFlight.threadId === threadId &&
        inFlight.text === synced.text &&
        inFlight.attachmentsKey === synced.attachments.map((a) => a.path).join('\u0000'),
    );
  };
  const isInFlightSubmissionRef = useRef(isInFlightSubmission);
  isInFlightSubmissionRef.current = isInFlightSubmission;
  const [pendingSends, setPendingSends] = useState<Readonly<Record<string, readonly PendingSend[]>>>({});
  const historyConfirmedSendsRef = useRef(new Set<string>());
  const updatePendingSends = useCallback(
    (key: string, update: (list: readonly PendingSend[]) => readonly PendingSend[]) => {
      setPendingSends((prev) => {
        const current = prev[key] ?? [];
        const next = update(current);
        if (next === current) return prev;
        const out = { ...prev };
        if (next.length > 0) out[key] = next;
        else delete out[key];
        return out;
      });
    },
    [],
  );
  const [aborting, setAborting] = useState(false);
  const [withdrawingEditClientId, setWithdrawingEditClientId] = useState<string | null>(null);
  const [removingClientId, setRemovingClientId] = useState<string | null>(null);
  const [unsentActions, setUnsentActions] = useState<Record<string, UnsentInputMutation>>({});
  const unsentActionsRef = useRef(unsentActions);
  const pendingTempLockRef = useRef<{ threadId: string; clientId: string } | null>(null);
  const editAbortControllerRef = useRef<AbortController | null>(null);
  const uncertainEditLocksRef = useRef<Map<string, { threadId: string; clientId: string }>>(new Map());
  const uncertainWithdrawalsRef = useRef<Map<string, PendingQueueWithdrawalRecord>>(new Map());
  const reconcilingWithdrawalsRef = useRef<Set<string>>(new Set());
  const reconciledQueueStateRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);
  const onSetQueuedInputEditLockRef = useRef(onSetQueuedInputEditLock);
  onSetQueuedInputEditLockRef.current = onSetQueuedInputEditLock;
  const onGetQueuedInputReceiptRef = useRef(onGetQueuedInputReceipt);
  onGetQueuedInputReceiptRef.current = onGetQueuedInputReceipt;
  const [steeringClientId, setSteeringClientId] = useState<string | null>(null);
  const [stashedDraftsByThread, setStashedDraftsByThread] = useState<Record<string, StashedComposerDraft[]>>({});
  const stashedDraftsRef = useRef<Record<string, StashedComposerDraft[]>>(stashedDraftsByThread);
  stashedDraftsRef.current = stashedDraftsByThread;
  const [openQueueMenu, setOpenQueueMenu] = useState<{
    clientId: string;
    bottom: number;
    right: number;
  } | null>(null);
  const [isCoarsePointer, setIsCoarsePointer] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(hover: none), (pointer: coarse)').matches;
  });
  const sendTooltipId = useId();
  const [plainEnterSends, setPlainEnterSends] = useState(() => sendMode !== 'mod-enter');
  const isTouchOnly = useVirtualKeyboardActive();
  const [sendError, setSendError] = useState<string | null>(null);
  const queueMove = useQueueMove({
    threadId: activeThread.id,
    executorId: activeThread.executorId,
    executorOnline: activeThread.executorOnline && !taskMoveFence,
    queueOrderKey: (inputProjection?.pendingQueue ?? []).map((item) => item.clientId).join('\u0000'),
    onMove: onMoveQueuedInput,
    reportFailure: (failed) => setSendError(failed ? t('thread.queueMoveFailed') : null),
  });
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [permissionPickerOpen, setPermissionPickerOpen] = useState(false);
  const [switchingPermissionThreads, setSwitchingPermissionThreads] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [optimisticPermissionByThread, setOptimisticPermissionByThread] = useState<
    Record<string, SharedPermissionMode>
  >({});
  const inFlightPermissionSwitchThreadsRef = useRef<Set<string>>(new Set());
  const queuedPermissionSwitchesRef = useRef<
    Map<
      string,
      {
        executorId: string;
        workingDirForPref?: string;
        mode: SharedPermissionMode;
      }
    >
  >(new Map());
  const onSetPermissionModeRef = useRef(onSetPermissionMode);
  onSetPermissionModeRef.current = onSetPermissionMode;
  const [switchingModelThreads, setSwitchingModelThreads] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [optimisticModelByThread, setOptimisticModelByThread] = useState<
    Record<string, ModelSelectionState>
  >({});
  const inFlightModelSwitchThreadsRef = useRef<Set<string>>(new Set());
  const queuedModelSwitchesRef = useRef<
    Map<
      string,
      {
        executorId: string;
        workingDirForModel?: string;
        selection: ModelSelectionState;
        catalog: ModelPickerCatalog;
      }
    >
  >(new Map());
  const onSwitchModelRef = useRef(onSwitchModel);
  onSwitchModelRef.current = onSwitchModel;
  const tRef = useRef(t);
  tRef.current = t;
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageTarget | null>(null);
  const [filePreview, setFilePreview] = useState<FilePreviewTarget | null>(null);
  const [activeInteractionId, setActiveInteractionId] = useState<string | null>(null);
  const [interactionsCollapsed, setInteractionsCollapsed] = useState(false);
  const seenBlockingInteractionIdsRef = useRef<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<MarkdownComposerHandle | null>(null);
  const composerBoxRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const queueMenuRef = useRef<HTMLDivElement | null>(null);
  // The task and the computer it runs on: what the rhythm strip remembers of its steps stays with
  // it, and goes when its messages are deleted.
  const workScope = makeThreadKey(activeThread.executorId, activeThread.sessionId ?? '');
  const forgottenWorkRevRef = useRef(workDetailsInvalidationRev);
  useEffect(() => {
    if (forgottenWorkRevRef.current === workDetailsInvalidationRev) return;
    forgottenWorkRevRef.current = workDetailsInvalidationRev;
    forgetWorkMemory(workScope);
  }, [workDetailsInvalidationRev, workScope]);
  const activeThreadIdRef = useRef<string>(activeThread.id);
  activeThreadIdRef.current = activeThread.id;
  const dragDepthRef = useRef(0);
  const pendingSendClientIdRef = useRef<string | null>(null);
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hasPositionedThreadRef = useRef<string | null>(null);
  const pendingThreadRestoreRef = useRef<{
    threadId: string;
    accountScope: string;
    snapshot: ThreadScrollSnapshot;
    appliedOnce: boolean;
    olderPagesWalked: number;
    walkingOlder: boolean;
    offlineExhausted: boolean;
  } | null>(null);
  const activeOlderRestoreTokenRef = useRef<typeof pendingThreadRestoreRef.current>(null);
  const [restoreTick, setRestoreTick] = useState(0);
  const hasTranscriptContentRef = useRef(false);
  const coveredRef = useRef(covered);
  coveredRef.current = covered;
  const canLoadOlderRemoteRef = useRef(canLoadOlderRemote);
  canLoadOlderRemoteRef.current = canLoadOlderRemote;
  const scrollAnchorSettleTimerRef = useRef<number | null>(null);
  const prevThreadIdRef = useRef<string>(activeThread.id);
  const prevFeatureTabIdsRef = useRef<readonly string[]>(featureTabs.map((t) => t.id));
  const shownFileTabsRef = useRef<{ threadId: string; ids: Set<string> }>({
    threadId: activeThread.id,
    ids: new Set(),
  });
  const tablistHadFocusRef = useRef(false);
  const hasInitialMsgHash =
    typeof window !== 'undefined' && window.location.hash.startsWith('#msg=');
  const nearBottomRef = useRef(!hasInitialMsgHash);
  const locatingHashTargetRef = useRef(hasInitialMsgHash);
  const lastScrollTopRef = useRef(0);
  const upwardScrollTravelRef = useRef(0);
  const smoothScrollingToBottomRef = useRef(false);
  const anchoredMessagesRef = useRef<RawMessage[] | null>(null);
  const clearProgrammaticScrollRafRef = useRef<number | null>(null);
  const pendingPrependAnchorRef = useRef<{
    threadId: string;
    mode: 'prepend' | 'revalidate';
    prevScrollHeight: number;
    prevScrollTop: number;
    prevDistanceFromBottom: number;
    wasNearBottom: boolean;
    visibleAnchors: Array<{ key: string; offsetFromContainerTop: number }>;
  } | null>(null);
  const olderLoadInFlightRef = useRef(false);
  const autoBackfillCountRef = useRef(0);
  const [autoBackfillPaused, setAutoBackfillPaused] = useState(false);
  const touchPullStartYRef = useRef<number | null>(null);
  const failedAutoRetryCountRef = useRef(0);
  const offlineCacheExhaustedRef = useRef(false);
  const olderRetryAfterRef = useRef(0);
  const olderRetryTimerRef = useRef<number | null>(null);
  const ignoreProgrammaticScrollRef = useRef(false);
  const hasMoreOlderRef = useRef(hasMoreOlder);
  hasMoreOlderRef.current = hasMoreOlder;
  const loadingMessagesRef = useRef(loadingMessages);
  loadingMessagesRef.current = loadingMessages;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const messagesLengthRef = useRef(messages.length);
  messagesLengthRef.current = messages.length;
  const visibleMessagesRef = useRef<RawMessage[]>(messages);
  const lastFollowTrimCheckedMessagesRef = useRef<RawMessage[] | null>(null);
  const onLoadOlderRef = useRef(onLoadOlder);
  onLoadOlderRef.current = onLoadOlder;
  const onTrimToRecentWindowRef = useRef(onTrimToRecentWindow);
  onTrimToRecentWindowRef.current = onTrimToRecentWindow;

  const attachments = useComposerAttachments({
    executorId: activeThread.executorId,
    scopeKey: activeThread.id,
    enabled: activeThread.executorOnline,
    discardOnScopeChange: false,
  });
  const attachmentsItemsRef = useRef(attachments.items);
  attachmentsItemsRef.current = attachments.items;
  const syncReadyAttachmentsRef = useRef(attachments.syncReadyAttachments);
  syncReadyAttachmentsRef.current = attachments.syncReadyAttachments;
  const restoreReadyAttachmentsRef = useRef(attachments.restoreReadyAttachments);
  restoreReadyAttachmentsRef.current = attachments.restoreReadyAttachments;

  // Hydrate and subscribe to cross-window per-thread composer draft sync (`text`, ready attachments, stashed drafts).
  useEffect(() => {
    const scope = accountScope;
    const threadId = activeThread.id;
    const executorId = activeThread.executorId;

    if (!scope || !threadId) return;

    const applySyncedDraft = (synced: ReturnType<typeof threadDraftSync.getDraft>) => {
      const attKey = synced.attachments.map((a) => a.path).join('\u0000');
      lastSyncedAttachmentsKeyRef.current = attKey;
      suppressAttachmentsSyncRef.current = true;
      setDraft(synced.text);
      syncReadyAttachmentsRef.current(synced.attachments, executorId);
      setStashedDraftsByThread((prev) => {
        const nextStashed = deserializeStashedDrafts(synced.stashedDrafts);
        const curList = prev[threadId] ?? EMPTY_STASHED_DRAFTS;
        const same =
          curList.length === nextStashed.length &&
          curList.every((c, i) => c.id === nextStashed[i]?.id && c.text === nextStashed[i]?.text);
        if (same) return prev;
        const next = { ...prev };
        if (nextStashed.length > 0) next[threadId] = nextStashed;
        else delete next[threadId];
        return next;
      });
      queueMicrotask(() => {
        suppressAttachmentsSyncRef.current = false;
      });
    };

    const withoutInFlight = (synced: ReturnType<typeof threadDraftSync.getDraft>) =>
      isInFlightSubmissionRef.current(scope, threadId, synced)
        ? { ...synced, text: '', attachments: [] }
        : synced;
    applySyncedDraft(withoutInFlight(threadDraftSync.getDraft(scope, threadId)));
    return threadDraftSync.subscribe(scope, threadId, (remote) => {
      if (activeThreadIdRef.current !== threadId) return;
      const next = withoutInFlight(remote);
      if (
        next.text !== draftRef.current ||
        next.attachments.map((a) => a.path).join('\u0000') !== lastSyncedAttachmentsKeyRef.current
      ) {
        invalidatePendingSendRef.current();
      }
      applySyncedDraft(next);
    });
  }, [accountScope, activeThread.id, activeThread.executorId]);

  // Broadcast ready attachment additions/removals for this thread to sibling windows.
  const readyAttachmentsKey = attachments.readyAttachments.map((a) => a.path).join('\u0000');
  useEffect(() => {
    if (!accountScope) return;
    if (suppressAttachmentsSyncRef.current) return;
    if (readyAttachmentsKey === lastSyncedAttachmentsKeyRef.current) return;
    lastSyncedAttachmentsKeyRef.current = readyAttachmentsKey;
    threadDraftSync.updateDraft(accountScope, activeThread.id, {
      attachments: attachments.readyAttachments,
    });
  }, [accountScope, activeThread.id, readyAttachmentsKey, attachments.readyAttachments]);

  const activeFeatureTab =
    activeTabId !== THREAD_CHAT_TAB_ID
      ? featureTabs.find((tab) => tab.id === activeTabId) ?? null
      : null;
  const isChatTabActive = activeFeatureTab === null;
  const isChatTabActiveRef = useRef(isChatTabActive);
  isChatTabActiveRef.current = isChatTabActive;

  const clearOlderRetryTimer = useCallback(() => {
    if (olderRetryTimerRef.current !== null) {
      window.clearTimeout(olderRetryTimerRef.current);
      olderRetryTimerRef.current = null;
    }
  }, []);

  const clearProgrammaticScrollRaf = useCallback(() => {
    if (clearProgrammaticScrollRafRef.current !== null) {
      window.cancelAnimationFrame(clearProgrammaticScrollRafRef.current);
      clearProgrammaticScrollRafRef.current = null;
    }
  }, []);

  const clearScrollAnchorSettleTimer = useCallback(() => {
    if (scrollAnchorSettleTimerRef.current !== null) {
      window.clearTimeout(scrollAnchorSettleTimerRef.current);
      scrollAnchorSettleTimerRef.current = null;
    }
  }, []);

  const captureAndSaveScrollPosition = useCallback(
    (
      scope: string,
      threadId: string,
      opts?: { withAnchors?: boolean; immediate?: boolean; allowUnpositioned?: boolean },
    ) => {
      if (!threadId) return;
      if (!opts?.allowUnpositioned && hasPositionedThreadRef.current !== threadId) return;
      if (!hasTranscriptContentRef.current) return;
      if (locatingHashTargetRef.current) return;
      const pending = pendingThreadRestoreRef.current;
      if (pending && pending.threadId === threadId) return;
      const el = scrollRef.current;
      if (!el) return;
      if (el.clientHeight <= 0 && el.scrollHeight <= 0 && el.scrollTop <= 0) return;
      saveThreadScrollSnapshot(
        scope,
        threadId,
        {
          scrollTop: el.scrollTop,
          visibleAnchors: opts?.withAnchors ? captureVisibleTranscriptAnchors(el) : [],
          savedAt: Date.now(),
          wasNearBottom: nearBottomRef.current,
        },
        { immediate: opts?.immediate },
      );
    },
    [],
  );

  const scheduleScrollAnchorSettle = useCallback(() => {
    clearScrollAnchorSettleTimer();
    const targetScope = accountScopeRef.current;
    const targetThreadId = activeThreadIdRef.current;
    scrollAnchorSettleTimerRef.current = window.setTimeout(() => {
      scrollAnchorSettleTimerRef.current = null;
      if (!mountedRef.current || activeThreadIdRef.current !== targetThreadId) return;
      if (!isChatTabActiveRef.current) return;
      captureAndSaveScrollPosition(targetScope, targetThreadId, { withAnchors: true });
    }, SCROLL_ANCHOR_SETTLE_MS);
  }, [captureAndSaveScrollPosition, clearScrollAnchorSettleTimer]);

  const prevRenderedThreadIdRef = useRef(activeThread.id);
  const prevRenderedAccountScopeRef = useRef(accountScope);
  const prevRenderedChatActiveRef = useRef(isChatTabActive);
  const prevRenderedCoveredRef = useRef(covered);
  if (
    prevRenderedThreadIdRef.current !== activeThread.id ||
    prevRenderedAccountScopeRef.current !== accountScope
  ) {
    if (prevRenderedChatActiveRef.current) {
      captureAndSaveScrollPosition(
        prevRenderedAccountScopeRef.current,
        prevRenderedThreadIdRef.current,
        { withAnchors: true, immediate: true },
      );
    }
    prevRenderedThreadIdRef.current = activeThread.id;
    prevRenderedAccountScopeRef.current = accountScope;
  } else if (prevRenderedChatActiveRef.current && !isChatTabActive) {
    captureAndSaveScrollPosition(accountScope, activeThread.id, {
      withAnchors: true,
      immediate: true,
    });
  } else if (!prevRenderedCoveredRef.current && covered && isChatTabActive) {
    captureAndSaveScrollPosition(accountScope, activeThread.id, {
      withAnchors: true,
      immediate: true,
    });
  }
  prevRenderedChatActiveRef.current = isChatTabActive;
  prevRenderedCoveredRef.current = covered;

  const setScrollTopProgrammatically = useCallback(
    (el: HTMLDivElement, nextTop: number) => {
      smoothScrollingToBottomRef.current = false;
      upwardScrollTravelRef.current = 0;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const clamped = Math.max(0, Math.min(nextTop, maxTop));
      if (Math.abs(clamped - el.scrollTop) < 0.5) {
        lastScrollTopRef.current = el.scrollTop;
        return;
      }
      ignoreProgrammaticScrollRef.current = true;
      el.scrollTop = clamped;
      lastScrollTopRef.current = el.scrollTop;
      clearProgrammaticScrollRaf();
      clearProgrammaticScrollRafRef.current = window.requestAnimationFrame(() => {
        clearProgrammaticScrollRafRef.current = null;
        ignoreProgrammaticScrollRef.current = false;
      });
    },
    [clearProgrammaticScrollRaf],
  );

  const captureScrollAnchor = useCallback(
    (threadId: string, mode: 'prepend' | 'revalidate') => {
      const currentEl = scrollRef.current;
      if (!currentEl || activeThreadIdRef.current !== threadId) return;
      const containerRect = currentEl.getBoundingClientRect();
      const visibleAnchors: Array<{ key: string; offsetFromContainerTop: number }> = [];
      if (containerRect.height > 0) {
        const nodes = currentEl.querySelectorAll<HTMLElement>('[data-transcript-key]');
        for (const node of nodes) {
          const key = node.dataset.transcriptKey;
          if (!key) continue;
          const rect = node.getBoundingClientRect();
          if (rect.bottom > containerRect.top && rect.top < containerRect.bottom) {
            visibleAnchors.push({
              key,
              offsetFromContainerTop: rect.top - containerRect.top,
            });
          } else if (visibleAnchors.length > 0 && rect.top >= containerRect.bottom) {
            break;
          }
        }
      }
      const prevDistanceFromBottom = Math.max(
        0,
        currentEl.scrollHeight - currentEl.scrollTop - currentEl.clientHeight,
      );
      pendingPrependAnchorRef.current = {
        threadId,
        mode,
        prevScrollHeight: currentEl.scrollHeight,
        prevScrollTop: currentEl.scrollTop,
        prevDistanceFromBottom,
        wasNearBottom: nearBottomRef.current,
        visibleAnchors,
      };
    },
    [],
  );

  const measureRetainedTailHeight = useCallback((el: HTMLDivElement): number => {
    const allMessages = messagesRef.current;
    if (allMessages.length <= TRANSCRIPT_TRIM_MIN_MESSAGES) return 0;
    const retainedMessages = new Set(
      allMessages.slice(allMessages.length - TRANSCRIPT_TRIM_KEEP_MESSAGES),
    );
    const retainedBaseKeys = new Set<string>();
    const vis = visibleMessagesRef.current;
    for (let i = 0; i < vis.length; i += 1) {
      const m = vis[i]!;
      if (!retainedMessages.has(m)) continue;
      retainedBaseKeys.add(m.id || m.clientId || `msg-${i}`);
    }
    if (retainedBaseKeys.size === 0) return 0;
    const containerRect = el.getBoundingClientRect();
    if (containerRect.height <= 0) return 0;
    const matchesRetained = (rawKey: string): boolean => {
      const base = rawKey.startsWith('act-') ? rawKey.slice(4) : rawKey;
      if (retainedBaseKeys.has(base)) return true;
      const lastDash = base.lastIndexOf('-');
      if (lastDash > 0 && /^\d+$/.test(base.slice(lastDash + 1))) {
        return retainedBaseKeys.has(base.slice(0, lastDash));
      }
      return false;
    };
    for (const node of el.querySelectorAll<HTMLElement>('[data-transcript-key]')) {
      const key = node.dataset.transcriptKey;
      if (!key || !matchesRetained(key)) continue;
      const nodeRect = node.getBoundingClientRect();
      const offsetFromContentTop = el.scrollTop + (nodeRect.top - containerRect.top);
      return Math.max(0, el.scrollHeight - offsetFromContentTop);
    }
    return 0;
  }, []);

  const maybeTrimToRecentWindow = useCallback(
    (el: HTMLDivElement, opts: { nearBottom: boolean; scrolledUp: boolean }) => {
      if (
        !opts.nearBottom ||
        opts.scrolledUp ||
        olderLoadInFlightRef.current ||
        locatingHashTargetRef.current ||
        messagesLengthRef.current <= TRANSCRIPT_TRIM_MIN_MESSAGES
      ) {
        return;
      }
      const minSafeScrollTop =
        computeOlderLoadThreshold(el.clientHeight) + TRANSCRIPT_TRIM_LOAD_HYSTERESIS_PX;
      if (el.scrollTop <= minSafeScrollTop) {
        return;
      }
      const retainedTailHeight = measureRetainedTailHeight(el);
      if (
        !shouldTrimTranscriptToRecentWindow({
          messageCount: messagesLengthRef.current,
          scrollTop: el.scrollTop,
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          retainedTailHeight,
          nearBottom: opts.nearBottom,
          scrolledUp: opts.scrolledUp,
          olderLoadInFlight: olderLoadInFlightRef.current,
        })
      ) {
        return;
      }
      captureScrollAnchor(activeThreadIdRef.current, 'revalidate');
      onTrimToRecentWindowRef.current?.();
    },
    [captureScrollAnchor, measureRetainedTailHeight],
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const el = scrollRef.current;
      if (!el) return;
      pendingThreadRestoreRef.current = null;
      if (hasTranscriptContentRef.current) {
        hasPositionedThreadRef.current = activeThreadIdRef.current;
      }
      nearBottomRef.current = true;
      setShowScrollToBottom(false);
      const reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const effectiveBehavior: ScrollBehavior =
        behavior === 'smooth' && !reducedMotion ? 'smooth' : 'auto';
      if (effectiveBehavior === 'smooth' && typeof el.scrollTo === 'function') {
        smoothScrollingToBottomRef.current = true;
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      } else {
        smoothScrollingToBottomRef.current = false;
        setScrollTopProgrammatically(el, el.scrollHeight);
        maybeTrimToRecentWindow(el, { nearBottom: true, scrolledUp: false });
        captureAndSaveScrollPosition(accountScopeRef.current, activeThreadIdRef.current, {
          withAnchors: false,
        });
        scheduleScrollAnchorSettle();
      }
    },
    [
      captureAndSaveScrollPosition,
      maybeTrimToRecentWindow,
      scheduleScrollAnchorSettle,
      setScrollTopProgrammatically,
    ],
  );

  const maybeTriggerLoadOlder = useCallback(
    (trigger: 'scroll' | 'auto') => {
      if (!isChatTabActiveRef.current) return;
      if (!hasMoreOlderRef.current || loadingMessagesRef.current) return;
      if (olderLoadInFlightRef.current || offlineCacheExhaustedRef.current) return;
      if (messagesLengthRef.current === 0) return;
      const loader = onLoadOlderRef.current;
      if (!loader) return;
      if (Date.now() < olderRetryAfterRef.current) return;

      const el = scrollRef.current;
      if (!el) return;
      const isUnfilledViewport = el.scrollHeight <= el.clientHeight + 2;
      const autoBackfillCap = isUnfilledViewport
        ? MAX_UNFILLED_VIEWPORT_AUTO_BACKFILL_PAGES
        : MAX_AUTO_BACKFILL_PAGES;
      if (trigger === 'auto' && autoBackfillCountRef.current >= autoBackfillCap) {
        setAutoBackfillPaused(true);
        return;
      }
      const threshold = computeOlderLoadThreshold(el.clientHeight);
      if (el.scrollTop > threshold) return;

      const targetThreadId = activeThreadIdRef.current;
      clearOlderRetryTimer();
      setAutoBackfillPaused(false);
      olderLoadInFlightRef.current = true;
      if (trigger === 'auto') {
        autoBackfillCountRef.current += 1;
      }

      void loader({
        beforeApply: () => {
          captureScrollAnchor(targetThreadId, 'prepend');
        },
      })
        .then((res) => {
          if (activeThreadIdRef.current !== targetThreadId) return;
          if (res.cacheExhaustedOffline) {
            offlineCacheExhaustedRef.current = true;
            setAutoBackfillPaused(true);
          }
          if (res.failed) {
            if (trigger === 'auto' && autoBackfillCountRef.current > 0) {
              autoBackfillCountRef.current -= 1;
            }
            olderRetryAfterRef.current = Date.now() + OLDER_RETRY_COOLDOWN_MS;
            // Schedule a bounded retry so a viewport-fitting first page (with no scrollbar)
            // recovers automatically after a transient timeout.
            if (failedAutoRetryCountRef.current < MAX_FAILED_AUTO_RETRIES) {
              failedAutoRetryCountRef.current += 1;
              clearOlderRetryTimer();
              olderRetryTimerRef.current = window.setTimeout(() => {
                olderRetryTimerRef.current = null;
                if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
                  maybeTriggerLoadOlder('auto');
                }
              }, OLDER_RETRY_COOLDOWN_MS);
            } else {
              setAutoBackfillPaused(true);
            }
            return;
          }
          failedAutoRetryCountRef.current = 0;
          if (res.loadedCount > 0 && res.hasMoreOlder) {
            window.requestAnimationFrame(() => {
              if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
                maybeTriggerLoadOlder('auto');
              }
            });
          } else if (!res.hasMoreOlder) {
            setAutoBackfillPaused(false);
          }
        })
        .finally(() => {
          if (activeThreadIdRef.current === targetThreadId) {
            olderLoadInFlightRef.current = false;
          }
        });
    },
    [captureScrollAnchor, clearOlderRetryTimer],
  );

  const triggerManualLoadOlder = useCallback(() => {
    if (!hasMoreOlderRef.current || loadingMessagesRef.current || olderLoadInFlightRef.current) return;
    autoBackfillCountRef.current = 0;
    failedAutoRetryCountRef.current = 0;
    olderRetryAfterRef.current = 0;
    offlineCacheExhaustedRef.current = false;
    clearOlderRetryTimer();
    setAutoBackfillPaused(false);
    maybeTriggerLoadOlder('scroll');
  }, [clearOlderRetryTimer, maybeTriggerLoadOlder]);

  // Wheel/touch gestures at the top recover a non-scrollable viewport without bypassing
  // retry backoff or offline cache exhaustion (only explicit button clicks reset those).
  const triggerGestureLoadOlder = useCallback(() => {
    if (!hasMoreOlderRef.current || loadingMessagesRef.current || olderLoadInFlightRef.current) return;
    if (offlineCacheExhaustedRef.current || Date.now() < olderRetryAfterRef.current) return;
    autoBackfillCountRef.current = 0;
    setAutoBackfillPaused(false);
    maybeTriggerLoadOlder('scroll');
  }, [maybeTriggerLoadOlder]);

  const handleTranscriptWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      if (e.deltaY >= 0) return;
      const el = scrollRef.current;
      if (!el || el.scrollTop > 1) return;
      if (!hasMoreOlderRef.current || olderLoadInFlightRef.current || loadingMessagesRef.current) return;
      // When collapsed work blocks fit within the viewport (`scrollHeight <= clientHeight`),
      // the browser never emits `scroll` events on upward wheel/trackpad gestures.
      triggerGestureLoadOlder();
    },
    [triggerGestureLoadOlder],
  );

  const handleTranscriptTouchStart = useCallback((e: ReactTouchEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || el.scrollTop > 1 || e.touches.length !== 1) {
      touchPullStartYRef.current = null;
      return;
    }
    touchPullStartYRef.current = e.touches[0]?.clientY ?? null;
  }, []);

  const handleTranscriptTouchMove = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      const startY = touchPullStartYRef.current;
      if (startY === null || e.touches.length !== 1) return;
      const el = scrollRef.current;
      if (!el || el.scrollTop > 1) {
        touchPullStartYRef.current = null;
        return;
      }
      const currentY = e.touches[0]?.clientY ?? startY;
      if (currentY - startY >= TOUCH_PULL_OLDER_THRESHOLD_PX) {
        touchPullStartYRef.current = null;
        triggerGestureLoadOlder();
      }
    },
    [triggerGestureLoadOlder],
  );

  const handleTranscriptTouchEnd = useCallback(() => {
    touchPullStartYRef.current = null;
  }, []);

  const handleTranscriptScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !isChatTabActiveRef.current) return;
    if (
      ignoreProgrammaticScrollRef.current &&
      Math.abs(el.scrollTop - lastScrollTopRef.current) < 1.5
    ) {
      ignoreProgrammaticScrollRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    ignoreProgrammaticScrollRef.current = false;
    const pendingRestore = pendingThreadRestoreRef.current;
    if (
      !hasTranscriptContentRef.current ||
      (pendingRestore &&
        pendingRestore.threadId === activeThreadIdRef.current &&
        !pendingRestore.appliedOnce)
    ) {
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    const prevScrollTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    if (pendingRestore && pendingRestore.threadId === activeThreadIdRef.current) {
      if (Math.abs(el.scrollTop - prevScrollTop) < 1) {
        return;
      }
      pendingThreadRestoreRef.current = null;
      hasPositionedThreadRef.current = activeThreadIdRef.current;
    }

    const { nearBottom, scrolledUp, atBottom, upwardTravelPx } = resolveNextNearBottom({
      prevNearBottom: nearBottomRef.current,
      prevScrollTop,
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      prevUpwardTravelPx: upwardScrollTravelRef.current,
    });
    upwardScrollTravelRef.current = upwardTravelPx;
    if (smoothScrollingToBottomRef.current) {
      if (scrolledUp || atBottom) {
        smoothScrollingToBottomRef.current = false;
      } else {
        nearBottomRef.current = true;
        captureAndSaveScrollPosition(accountScopeRef.current, activeThreadIdRef.current, {
          withAnchors: false,
        });
        scheduleScrollAnchorSettle();
        return;
      }
    }
    nearBottomRef.current = nearBottom;
    setShowScrollToBottom(!nearBottom && el.scrollHeight - el.clientHeight > 120);
    autoBackfillCountRef.current = 0;
    failedAutoRetryCountRef.current = 0;
    captureAndSaveScrollPosition(accountScopeRef.current, activeThreadIdRef.current, {
      withAnchors: false,
    });
    scheduleScrollAnchorSettle();
    maybeTrimToRecentWindow(el, { nearBottom, scrolledUp });
    const scrolledDown = el.scrollTop > prevScrollTop + 1;
    if (!scrolledDown) {
      maybeTriggerLoadOlder('scroll');
    }
  }, [
    captureAndSaveScrollPosition,
    maybeTriggerLoadOlder,
    maybeTrimToRecentWindow,
    scheduleScrollAnchorSettle,
  ]);

  // Track coarse/touch pointers so touch tablets also get the explicit dropdown menu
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

  // Close mobile/touch queued-item action menu on outside pointerdown, Escape, scroll, or resize
  useEffect(() => {
    if (!openQueueMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && queueMenuRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('[data-queue-menu-trigger]')?.getAttribute('data-queue-menu-trigger') ===
          openQueueMenu.clientId
      ) {
        return;
      }
      setOpenQueueMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenQueueMenu(null);
      }
    };
    const onClose = () => setOpenQueueMenu(null);
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onClose);
    window.addEventListener('scroll', onClose, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('scroll', onClose, true);
    };
  }, [openQueueMenu]);

  // Close queued-item menu if the item leaves the queue
  useEffect(() => {
    if (!openQueueMenu) return;
    const stillQueued = inputProjection?.pendingQueue.some(
      (item) => item.clientId === openQueueMenu.clientId,
    );
    if (!stillQueued) {
      setOpenQueueMenu(null);
    }
  }, [inputProjection?.pendingQueue, openQueueMenu]);

  useLayoutEffect(() => {
    return () => {
      if (isChatTabActiveRef.current && !coveredRef.current) {
        captureAndSaveScrollPosition(accountScopeRef.current, activeThreadIdRef.current, {
          withAnchors: true,
        });
      }
      flushThreadScrollStore();
    };
  }, [captureAndSaveScrollPosition]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const persistActivePosition = () => {
      if (isChatTabActiveRef.current && !coveredRef.current) {
        captureAndSaveScrollPosition(accountScopeRef.current, activeThreadIdRef.current, {
          withAnchors: true,
        });
      }
      flushThreadScrollStore();
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        persistActivePosition();
      }
    };
    window.addEventListener('pagehide', persistActivePosition);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      window.removeEventListener('pagehide', persistActivePosition);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [captureAndSaveScrollPosition]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearOlderRetryTimer();
      clearProgrammaticScrollRaf();
      clearScrollAnchorSettleTimer();
      editAbortControllerRef.current?.abort();
      editAbortControllerRef.current = null;
      const pendingLock = pendingTempLockRef.current;
      if (pendingLock) {
        pendingTempLockRef.current = null;
        void onSetQueuedInputEditLockRef.current
          ?.(pendingLock.threadId, pendingLock.clientId, false)
          .catch(() => undefined);
      }
      if (uncertainEditLocksRef.current.size > 0) {
        const pendingCleanup = [...uncertainEditLocksRef.current.values()];
        uncertainEditLocksRef.current.clear();
        for (const entry of pendingCleanup) {
          void onSetQueuedInputEditLockRef.current
            ?.(entry.threadId, entry.clientId, false)
            .catch(() => undefined);
        }
      }
    };
  }, []);

  // Automatically retry releasing any uncertain transient edit lock (from an earlier
  // timed-out/disconnected attachment capture) once the executor is online and Desktop
  // still reports that clientId locked.
  useEffect(() => {
    if (!activeThread.executorOnline || !inputProjection?.queueEditLocks?.length) return;
    const activeLocks = new Set(inputProjection.queueEditLocks);
    for (const [key, entry] of uncertainEditLocksRef.current.entries()) {
      if (entry.threadId !== activeThread.id) continue;
      if (!activeLocks.has(entry.clientId)) {
        uncertainEditLocksRef.current.delete(key);
        continue;
      }
      if (pendingTempLockRef.current?.clientId === entry.clientId) {
        continue;
      }
      void onSetQueuedInputEditLockRef.current
        ?.(entry.threadId, entry.clientId, false)
        .then((proj) => {
          if (!proj?.queueEditLocks?.includes(entry.clientId)) {
            uncertainEditLocksRef.current.delete(key);
          }
        })
        .catch(() => undefined);
    }
  }, [activeThread.executorOnline, activeThread.id, inputProjection?.queueEditLocks]);

  useLayoutEffect(() => {
    editAbortControllerRef.current?.abort();
    editAbortControllerRef.current = null;
    const pendingLock = pendingTempLockRef.current;
    if (pendingLock && pendingLock.threadId !== activeThread.id) {
      pendingTempLockRef.current = null;
      const lockKey = `${pendingLock.threadId}::${pendingLock.clientId}`;
      void onSetQueuedInputEditLockRef.current
        ?.(pendingLock.threadId, pendingLock.clientId, false)
        .catch(() => {
          uncertainEditLocksRef.current.set(lockKey, {
            threadId: pendingLock.threadId,
            clientId: pendingLock.clientId,
          });
        });
    }
    const urlTargetsMsgHash =
      typeof window !== 'undefined' &&
      window.location.hash.startsWith('#msg=') &&
      doesUrlTargetThread(
        window.location.pathname,
        window.location.search,
        activeThread,
        embedded,
        urlAnchorContext,
      );
    const savedSnapshot = urlTargetsMsgHash
      ? null
      : getThreadScrollSnapshot(accountScope, activeThread.id);
    hasPositionedThreadRef.current = null;
    if (urlTargetsMsgHash) {
      pendingThreadRestoreRef.current = null;
      nearBottomRef.current = false;
      locatingHashTargetRef.current = true;
    } else if (savedSnapshot) {
      pendingThreadRestoreRef.current = {
        threadId: activeThread.id,
        accountScope,
        snapshot: savedSnapshot,
        appliedOnce: false,
        olderPagesWalked: 0,
        walkingOlder: false,
        offlineExhausted: false,
      };
      nearBottomRef.current = false;
      locatingHashTargetRef.current = false;
    } else {
      pendingThreadRestoreRef.current = null;
      nearBottomRef.current = true;
      locatingHashTargetRef.current = false;
    }
    lastScrollTopRef.current = 0;
    upwardScrollTravelRef.current = 0;
    smoothScrollingToBottomRef.current = false;
    anchoredMessagesRef.current = null;
    lastFollowTrimCheckedMessagesRef.current = null;
    pendingPrependAnchorRef.current = null;
    activeOlderRestoreTokenRef.current = null;
    olderLoadInFlightRef.current = false;
    autoBackfillCountRef.current = 0;
    setAutoBackfillPaused(false);
    touchPullStartYRef.current = null;
    failedAutoRetryCountRef.current = 0;
    offlineCacheExhaustedRef.current = false;
    olderRetryAfterRef.current = 0;
    clearOlderRetryTimer();
    clearProgrammaticScrollRaf();
    clearScrollAnchorSettleTimer();
    ignoreProgrammaticScrollRef.current = false;
    setShowScrollToBottom(false);
    setSendError(null);
    setModelPickerOpen(false);
    setPermissionPickerOpen(false);
    setIsDragOver(false);
    setAborting(false);
    setWithdrawingEditClientId(null);
    setRemovingClientId(null);
    setSteeringClientId(null);
    setOpenQueueMenu(null);
    dragDepthRef.current = 0;
    pendingSendClientIdRef.current = null;
    setLightboxImage(null);
    setFilePreview(null);
    setActiveInteractionId(null);
    setInteractionsCollapsed(false);
    seenBlockingInteractionIdsRef.current = new Set();
  }, [
    accountScope,
    activeThread.id,
    clearOlderRetryTimer,
    clearProgrammaticScrollRaf,
    clearScrollAnchorSettleTimer,
  ]);

  // Register pre-mutation scroll anchor capture so external history mutations (e.g. SWR
  // revalidation replacing/removing rows) preserve exact reading position anchored to a
  // surviving visible transcript item rather than shifting for changes below the viewport.
  useEffect(() => {
    if (!onRegisterScrollAnchorCapture) return;
    onRegisterScrollAnchorCapture(() => {
      if (!isChatTabActiveRef.current) return;
      captureScrollAnchor(activeThreadIdRef.current, 'revalidate');
    });
    return () => {
      onRegisterScrollAnchorCapture(null);
    };
  }, [captureScrollAnchor, onRegisterScrollAnchorCapture]);

  const unsentLayoutKey = (inputProjection?.unsentInputs ?? [])
    .map((entry) => `${entry.item.clientId}\u0000${entry.generation}`)
    .join('\u0001');
  const unsentLayoutKeyRef = useRef(unsentLayoutKey);
  if (unsentLayoutKeyRef.current !== unsentLayoutKey) {
    unsentLayoutKeyRef.current = unsentLayoutKey;
    if (isChatTabActiveRef.current && !pendingPrependAnchorRef.current) {
      captureScrollAnchor(activeThread.id, 'revalidate');
    }
  }

  // Restore exact viewport scroll position before paint when older messages are prepended, trimmed, or revalidated.
  useLayoutEffect(() => {
    const anchor = pendingPrependAnchorRef.current;
    if (!anchor) return;
    pendingPrependAnchorRef.current = null;
    if (anchor.threadId !== activeThread.id || !isChatTabActiveRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const prevTop = el.scrollTop;
    let nextTop = prevTop;
    const shouldStickToBottom =
      smoothScrollingToBottomRef.current ||
      (anchor.wasNearBottom &&
        (anchor.prevScrollHeight <= el.clientHeight || anchor.prevDistanceFromBottom <= 2));
    if (shouldStickToBottom) {
      nextTop = Math.max(0, el.scrollHeight - el.clientHeight);
      nearBottomRef.current = true;
    } else {
      let anchoredByVisibleItem = false;
      if (anchor.visibleAnchors.length > 0) {
        const containerRect = el.getBoundingClientRect();
        if (containerRect.height > 0) {
          const nodesByKey = new Map<string, HTMLElement>();
          for (const node of el.querySelectorAll<HTMLElement>('[data-transcript-key]')) {
            const key = node.dataset.transcriptKey;
            if (key) nodesByKey.set(key, node);
          }
          for (const candidate of anchor.visibleAnchors) {
            const node = nodesByKey.get(candidate.key);
            if (!node) continue;
            const newOffset = node.getBoundingClientRect().top - containerRect.top;
            const shift = newOffset - candidate.offsetFromContainerTop;
            nextTop = Math.max(0, prevTop + shift);
            anchoredByVisibleItem = true;
            break;
          }
        }
      }
      // Fall back to total scrollHeight delta only for strictly prepended pages (never for
      // revalidation, where below-viewport deletions would otherwise shift scrollTop upward).
      if (!anchoredByVisibleItem && anchor.mode === 'prepend') {
        const delta = el.scrollHeight - anchor.prevScrollHeight;
        if (delta !== 0) {
          nextTop = Math.max(0, anchor.prevScrollTop + delta);
        }
      }
      nearBottomRef.current = anchor.wasNearBottom
        ? isNearScrollBottom(nextTop, el.clientHeight, el.scrollHeight)
        : false;
      anchoredMessagesRef.current = messages;
    }
    setScrollTopProgrammatically(el, nextTop);
    setShowScrollToBottom(!nearBottomRef.current && el.scrollHeight - el.clientHeight > 120);
  }, [activeThread.id, messages, unsentLayoutKey, setScrollTopProgrammatically]);

  // Keep the latest reply anchored at the bottom when the transcript viewport resizes
  // (e.g. mobile software keyboard opening) if the user was already following the bottom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let prevHeight = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextHeight = el.clientHeight;
      if (nextHeight === prevHeight) return;
      prevHeight = nextHeight;
      if (!isChatTabActive || coveredRef.current || !nearBottomRef.current) return;
      setScrollTopProgrammatically(el, Math.max(0, el.scrollHeight - nextHeight));
      setShowScrollToBottom(false);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeThread.id, isChatTabActive, setScrollTopProgrammatically]);

  // Resume older-history loading automatically once remote connectivity returns, and
  // silently backfill when the initial visible window doesn't yet fill the scroll buffer.
  useEffect(() => {
    if (canLoadOlderRemote) {
      offlineCacheExhaustedRef.current = false;
      olderRetryAfterRef.current = 0;
      failedAutoRetryCountRef.current = 0;
      setAutoBackfillPaused(false);
      clearOlderRetryTimer();
      const pending = pendingThreadRestoreRef.current;
      if (pending && pending.threadId === activeThreadIdRef.current && pending.offlineExhausted) {
        pending.offlineExhausted = false;
        setRestoreTick((n) => n + 1);
      }
    }
  }, [canLoadOlderRemote, clearOlderRetryTimer]);

  useEffect(() => {
    if (!hasMoreOlder) {
      setAutoBackfillPaused(false);
    }
  }, [hasMoreOlder]);

  useEffect(() => {
    if (!isChatTabActive || !hasMoreOlder || loadingMessages || messages.length === 0) return;
    const rafId = window.requestAnimationFrame(() => {
      if (mountedRef.current) {
        maybeTriggerLoadOlder('auto');
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [
    activeThread.id,
    isChatTabActive,
    hasMoreOlder,
    loadingMessages,
    messages.length,
    canLoadOlderRemote,
    maybeTriggerLoadOlder,
  ]);

  useEffect(() => {
    if (!isChatTabActiveRef.current || coveredRef.current || locatingHashTargetRef.current) return;
    if (pendingThreadRestoreRef.current?.threadId === activeThread.id) return;
    const el = scrollRef.current;
    if (!el) return;
    if (anchoredMessagesRef.current === messages) {
      anchoredMessagesRef.current = null;
      return;
    }
    if (nearBottomRef.current) {
      setScrollTopProgrammatically(el, el.scrollHeight);
      if (hasTranscriptContentRef.current && !loadingMessagesRef.current) {
        hasPositionedThreadRef.current = activeThread.id;
      }
      if (lastFollowTrimCheckedMessagesRef.current !== messages) {
        lastFollowTrimCheckedMessagesRef.current = messages;
        maybeTrimToRecentWindow(el, { nearBottom: true, scrolledUp: false });
      }
    } else if (hasPositionedThreadRef.current === activeThread.id) {
      setShowScrollToBottom(el.scrollHeight - el.clientHeight > 120);
    }
  }, [
    activeThread.id,
    messages,
    streaming.text,
    streaming.thinking,
    streaming.tools.length,
    streaming.timeline?.length,
    maybeTrimToRecentWindow,
    setScrollTopProgrammatically,
  ]);

  // Restore focus to the surviving active tab when a removed tab (via close button or
  // global close-tab shortcut) previously held focus inside the tab strip.
  useEffect(() => {
    const sameThread = prevThreadIdRef.current === activeThread.id;
    prevThreadIdRef.current = activeThread.id;
    const prevIds = prevFeatureTabIdsRef.current;
    const nextIds = featureTabs.map((t) => t.id);
    prevFeatureTabIdsRef.current = nextIds;
    if (!sameThread) return;
    const removedAny = prevIds.some((id) => !nextIds.includes(id));
    if (!removedAny || !tablistHadFocusRef.current) return;
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && !tablistRef.current?.contains(activeEl)) {
      tablistHadFocusRef.current = false;
      return;
    }
    const targetId = activeFeatureTab?.id ?? THREAD_CHAT_TAB_ID;
    tabButtonRefs.current.get(targetId)?.focus();
  }, [activeThread.id, featureTabs, activeFeatureTab?.id]);

  // The tab being shown is brought into view in a strip too long for the bar. Only the strip moves:
  // the transcript's own scroll position is not this effect's to touch.
  useEffect(() => {
    const strip = tablistRef.current;
    // The whole tab, with its close control.
    const tab = tabButtonRefs.current.get(activeFeatureTab?.id ?? THREAD_CHAT_TAB_ID)?.parentElement;
    if (!strip || !tab) return;
    const reveal = () => {
      const stripBox = strip.getBoundingClientRect();
      const tabBox = tab.getBoundingClientRect();
      // Clear of the fade at either edge.
      const margin = 28;
      if (tabBox.left < stripBox.left + margin) strip.scrollLeft -= stripBox.left + margin - tabBox.left;
      else if (tabBox.right > stripBox.right - margin) strip.scrollLeft += tabBox.right - (stripBox.right - margin);
    };
    reveal();
    // The bar's other controls arrive after the tabs and narrow the strip, and a tab widens when
    // its name does: either can leave the tab shown under the edge.
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(tab);
    return () => observer.disconnect();
  }, [activeThread.id, activeFeatureTab?.id]);

  const tabOrderIds = [THREAD_CHAT_TAB_ID, ...featureTabs.map((tab) => tab.id)];
  // With more tabs than fit, the strip scrolls sideways and fades at the edge it continues past.
  const tabStrip = useHorizontalScrollStrip<HTMLDivElement>(tabOrderIds.join('\n'));
  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentId: string) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const idx = tabOrderIds.indexOf(currentId);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrderIds.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrderIds.length) % tabOrderIds.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabOrderIds.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextId = tabOrderIds[nextIdx]!;
    onSelectTab(nextId);
    tabButtonRefs.current.get(nextId)?.focus();
  };

  const creationPending = Boolean(pendingCreation);
  const isReviewThread = activeThread.source === 'review';
  const isSshCodexThread =
    Boolean(activeThread.remoteHostId) &&
    normalizeAgentKindToHarness(activeThread.agentKind) === 'codex';
  const switchingModel = switchingModelThreads.has(activeThread.id);
  const switchingPermission = switchingPermissionThreads.has(activeThread.id);
  const canSwitchModel =
    Boolean(onSwitchModel) &&
    acceptsInput &&
    !creationPending &&
    !isReviewThread &&
    !isSshCodexThread &&
    !switchingPermission;

  // Disable permission changes while a model/engine switch is in flight or deferred/preparing
  // so an ACP admission snapshot cannot overwrite a newly narrowed permission mode.
  const canSwitchPermission =
    Boolean(onSetPermissionMode) &&
    acceptsInput &&
    !creationPending &&
    !isReviewThread &&
    !switchingModel &&
    !modelSwitchIntent;
  const rawCommittedPermissionMode = useMemo(
    () => normalizeStoredPermissionMode(activeThread.permissionMode),
    [activeThread.permissionMode],
  );
  const optimisticPermissionMode = optimisticPermissionByThread[activeThread.id] ?? null;
  // Display the runner's actual committed (or optimistic) permission mode independently of
  // `supportedPermissionModes` so a missing/loading remote ACP catalog never mislabels an
  // existing Full access thread as Default permissions; `PermissionPicker` disables changes
  // when `supportedPermissionModes` is empty.
  const displayedPermissionMode: SharedPermissionMode =
    optimisticPermissionMode ?? rawCommittedPermissionMode ?? 'ask';
  const showPermissionMenu =
    shouldShowPermissionMenu(defaultPermissionMode, displayedPermissionMode) ||
    switchingPermission;
  const isCommittedAcpThread =
    isPluginEngineProviderId(activeThread.providerId) || activeThread.agentKind === 'acp';

  const {
    catalog: rawModelCatalog,
    runnerMeta: threadRunnerMeta,
    loading: loadingModelCatalog,
  } = useRunnerModelCatalog({
    executorId: activeThread.executorId,
    enabled:
      !covered &&
      activeThread.executorOnline &&
      !creationPending &&
      isChatTabActive &&
      (!isSshCodexThread || showPermissionMenu),
    pickerOpen:
      !covered &&
      (modelPickerOpen || permissionPickerOpen) &&
      isChatTabActive &&
      (!isSshCodexThread || permissionPickerOpen),
    refreshPluginsOnPickerOpen: modelPickerOpen || isCommittedAcpThread,
  });

  const modelCatalog = useMemo(
    () =>
      filterCatalogForThread(rawModelCatalog, {
        remoteHostId: activeThread.remoteHostId,
        agentKind: activeThread.agentKind,
      }),
    [rawModelCatalog, activeThread.remoteHostId, activeThread.agentKind],
  );
  const modelCatalogRef = useRef(modelCatalog);
  modelCatalogRef.current = modelCatalog;

  const renderCompanionModelChooser = () =>
    canSwitchModel && modelCatalog.allItems.length > 0 && !hideComposerForInteraction ? (
      <button
        type="button"
        className="nara-input-icon-btn"
        title={t('thread.companionModelChoose')}
        aria-label={t('thread.companionModelChoose')}
        onClick={() => {
          setPermissionPickerOpen(false);
          setModelPickerOpen(true);
        }}
      >
        <Sparkles size={13} />
      </button>
    ) : null;

  const committedModelRoute = useMemo<ThreadModelRoute>(
    () => ({
      agentKind: activeThread.agentKind,
      model: activeThread.model,
      providerId: activeThread.providerId ?? null,
      agentDeviceId: activeThread.agentDeviceId ?? null,
      effort: activeThread.effort ?? null,
      fastMode: activeThread.fastMode ?? false,
    }),
    [
      activeThread.agentKind,
      activeThread.model,
      activeThread.providerId,
      activeThread.agentDeviceId,
      activeThread.effort,
      activeThread.fastMode,
    ],
  );

  const effectiveModelRoute = useMemo<ThreadModelRoute>(() => {
    if (modelSwitchIntent) {
      return {
        agentKind: modelSwitchIntent.targetAgentKind,
        model: modelSwitchIntent.model,
        providerId: modelSwitchIntent.providerId,
        agentDeviceId:
          modelSwitchIntent.agentDeviceId !== undefined
            ? modelSwitchIntent.agentDeviceId
            : (activeThread.agentDeviceId ?? null),
        effort: modelSwitchIntent.effort ?? null,
        fastMode: modelSwitchIntent.fastMode ?? false,
      };
    }
    return committedModelRoute;
  }, [modelSwitchIntent, committedModelRoute, activeThread.agentDeviceId]);

  const currentModelSource = useMemo(
    () =>
      effectiveModelRoute.providerId?.trim()
        ? {
            agentDeviceId: normalizeAgentDeviceId(
              effectiveModelRoute.agentDeviceId,
              activeThread.executorId,
            ),
            providerId: effectiveModelRoute.providerId.trim(),
          }
        : null,
    [effectiveModelRoute.providerId, effectiveModelRoute.agentDeviceId, activeThread.executorId],
  );

  const slashPluginEngineActive =
    isPluginEngineProviderId(effectiveModelRoute.providerId) ||
    effectiveModelRoute.agentKind === 'acp';
  const slash = useSlashCommands({
    enabled: !covered && acceptsInput && !creationPending && isChatTabActive,
    accountScope,
    executorId: activeThread.executorId,
    agentKind: effectiveModelRoute.agentKind,
    workingDir: activeThread.workingDir,
    sessionId: activeThread.sessionId,
    remoteHostId: activeThread.remoteHostId,
    pluginEngineActive: slashPluginEngineActive,
    agentDeviceId: effectiveModelRoute.agentDeviceId,
    composerRef,
  });

  const [modelNameCacheVersion, setModelNameCacheVersion] = useState(0);
  const modelNameGenRef = useRef<{
    scope: string;
    gens: ModelNameInvalidationGenerations;
  } | null>(null);
  if (!modelNameGenRef.current || modelNameGenRef.current.scope !== accountScope) {
    modelNameGenRef.current = {
      scope: accountScope,
      gens: readModelNameInvalidationGenerations(accountScope),
    };
  }
  useEffect(() => {
    if (!accountScope) return;
    const bump = () => setModelNameCacheVersion((v) => v + 1);
    const unsubscribe = subscribeModelNameCache(accountScope, bump);
    const onStorage = (event: StorageEvent) => {
      if (isModelNameCacheStorageEvent(accountScope, event.key)) {
        bump();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onStorage);
    };
  }, [accountScope]);

  useEffect(() => {
    if (
      accountScope &&
      activeThread.executorId &&
      threadRunnerMeta &&
      threadRunnerMeta.deviceId === activeThread.executorId &&
      !threadRunnerMeta.agentsLoadError
    ) {
      recordRunnerMetaModelNames(accountScope, threadRunnerMeta, {
        deviceId: activeThread.executorId,
        expectedGenerations: modelNameGenRef.current?.gens,
        replaceRemoteCatalogs: false,
      });
    }
  }, [accountScope, activeThread.executorId, threadRunnerMeta]);

  const optimisticModelSelection = optimisticModelByThread[activeThread.id] ?? null;
  const matchedModelSelection = useMemo(
    () =>
      matchThreadModelSelection(effectiveModelRoute, modelCatalog, {
        localDeviceId: activeThread.executorId,
      }),
    [effectiveModelRoute, modelCatalog, activeThread.executorId],
  );
  const displayedModelSelection = optimisticModelSelection ?? matchedModelSelection;
  const cachedEffectiveModelDisplay = useMemo(
    () =>
      resolveCachedModelDisplay(accountScope, effectiveModelRoute, {
        executorId: activeThread.executorId,
      }),
    [accountScope, effectiveModelRoute, activeThread.executorId, modelNameCacheVersion],
  );
  const fallbackModelDisplay = useMemo(
    () => formatFallbackModelDisplay(effectiveModelRoute, cachedEffectiveModelDisplay),
    [effectiveModelRoute, cachedEffectiveModelDisplay],
  );
  const cachedCommittedModelDisplay = useMemo(
    () =>
      modelSwitchIntent && !optimisticModelSelection
        ? resolveCachedModelDisplay(accountScope, committedModelRoute, {
            executorId: activeThread.executorId,
          })
        : null,
    [
      accountScope,
      modelSwitchIntent,
      optimisticModelSelection,
      committedModelRoute,
      activeThread.executorId,
      modelNameCacheVersion,
    ],
  );
  const committedModelDisplay = useMemo<FallbackModelDisplay | null>(() => {
    if (!modelSwitchIntent || optimisticModelSelection) return null;
    const matchedCommitted = matchThreadModelSelection(committedModelRoute, modelCatalog, {
      localDeviceId: activeThread.executorId,
    });
    const resolvedCommitted = resolveSelectedModel(matchedCommitted, modelCatalog);
    if (resolvedCommitted) {
      return {
        displayName: resolvedCommitted.item.displayName,
        iconKind: resolvedCommitted.item.iconKind,
        effort:
          resolvedCommitted.harness.efforts.length > 0 ? resolvedCommitted.effort : '',
        speed: resolvedCommitted.speed,
      };
    }
    return formatFallbackModelDisplay(committedModelRoute, cachedCommittedModelDisplay);
  }, [
    modelSwitchIntent,
    optimisticModelSelection,
    committedModelRoute,
    modelCatalog,
    activeThread.executorId,
    cachedCommittedModelDisplay,
  ]);

  // Schedule a one-shot local expiry invalidation when either fallback display comes from a
  // time-bounded remote/shared catalog so open offline threads drop stale labels on time.
  const earliestCachedModelExpiry = useMemo(() => {
    const a = cachedEffectiveModelDisplay?.expiresAt;
    const b = cachedCommittedModelDisplay?.expiresAt;
    if (typeof a === 'number' && typeof b === 'number') return Math.min(a, b);
    return typeof a === 'number' ? a : typeof b === 'number' ? b : null;
  }, [cachedEffectiveModelDisplay?.expiresAt, cachedCommittedModelDisplay?.expiresAt]);
  useEffect(() => {
    if (earliestCachedModelExpiry === null) return;
    const delayMs = Math.max(0, earliestCachedModelExpiry - Date.now()) + 20;
    const timer = window.setTimeout(() => {
      setModelNameCacheVersion((v) => v + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [earliestCachedModelExpiry]);

  const clearThreadModelSwitchUi = useCallback((targetThreadId: string) => {
    setOptimisticModelByThread((prev) => {
      if (!(targetThreadId in prev)) return prev;
      const next = { ...prev };
      delete next[targetThreadId];
      return next;
    });
    setSwitchingModelThreads((prev) => {
      if (!prev.has(targetThreadId)) return prev;
      const next = new Set(prev);
      next.delete(targetThreadId);
      return next;
    });
  }, []);

  const drainPermissionSwitchQueueRef = useRef<(targetThreadId: string) => void>(() => {});
  const drainModelSwitchQueueRef = useRef<(targetThreadId: string) => void>(() => {});

  const drainModelSwitchQueue = useCallback(
    (targetThreadId: string) => {
      if (
        inFlightModelSwitchThreadsRef.current.has(targetThreadId) ||
        inFlightPermissionSwitchThreadsRef.current.has(targetThreadId)
      ) {
        return;
      }
      const queued = queuedModelSwitchesRef.current.get(targetThreadId);
      if (!queued) return;
      queuedModelSwitchesRef.current.delete(targetThreadId);
      if (!mountedRef.current) return;
      const resolved = resolveSelectedModel(queued.selection, queued.catalog);
      const switchFn = onSwitchModelRef.current;
      if (!resolved || !switchFn) {
        clearThreadModelSwitchUi(targetThreadId);
        return;
      }
      inFlightModelSwitchThreadsRef.current.add(targetThreadId);
      setSwitchingModelThreads((prev) => {
        if (prev.has(targetThreadId)) return prev;
        const next = new Set(prev);
        next.add(targetThreadId);
        return next;
      });
      if (activeThreadIdRef.current === targetThreadId) {
        setSendError(null);
      }
      void switchFn(targetThreadId, {
        targetAgentKind: resolved.harness.id,
        model: resolved.harness.wireModelId || resolved.item.modelId,
        providerId: resolved.item.providerId || null,
        agentDeviceId: resolved.item.agentDeviceId ?? null,
        effort: resolved.effort || null,
        fastMode: resolved.item.kind === 'plugin' ? false : resolved.speed,
      })
        .then((res) => {
          if (!res.superseded && queued.executorId) {
            const effectiveSelection: ModelSelectionState = {
              itemId: resolved.item.id,
              harness: resolved.harness.id,
              effort: resolved.effort,
              speed: resolved.item.kind === 'plugin' ? false : resolved.speed,
            };
            void api.saveExecutorComposerPrefs(queued.executorId, {
              lastModel: effectiveSelection,
              ...(queued.workingDirForModel !== undefined
                ? {
                    lastModelForDir: {
                      workingDir: queued.workingDirForModel,
                      model: effectiveSelection,
                    },
                  }
                : {}),
            });
          }
        })
        .catch((err) => {
          if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
            const errCode = (err as { code?: unknown } | null)?.code;
            setSendError(
              errCode === CONTEXT_WINDOW_CONFIRMATION_ERROR_CODE
                ? tRef.current('thread.modelSwitchContextWindowConfirm')
                : err instanceof Error
                  ? err.message
                  : String(err),
            );
          }
        })
        .finally(() => {
          inFlightModelSwitchThreadsRef.current.delete(targetThreadId);
          if (!mountedRef.current) return;
          if (queuedModelSwitchesRef.current.has(targetThreadId)) {
            drainModelSwitchQueue(targetThreadId);
          } else {
            clearThreadModelSwitchUi(targetThreadId);
            if (queuedPermissionSwitchesRef.current.has(targetThreadId)) {
              drainPermissionSwitchQueueRef.current(targetThreadId);
            }
          }
        });
    },
    [clearThreadModelSwitchUi],
  );
  drainModelSwitchQueueRef.current = drainModelSwitchQueue;

  const handleSelectModel = useCallback(
    (next: ModelSelectionState) => {
      if (!canSwitchModel || !onSwitchModelRef.current) return;
      const catalogSnapshot = modelCatalogRef.current;
      if (!resolveSelectedModel(next, catalogSnapshot)) return;
      const targetThreadId = activeThread.id;
      setOptimisticModelByThread((prev) => ({ ...prev, [targetThreadId]: next }));
      const isLocalUserThread =
        !activeThread.remoteHostId &&
        !activeThread.isBuddyThread &&
        !activeThread.isAutomationThread &&
        activeThread.orcaRole !== 'worker' &&
        activeThread.source?.trim().toLowerCase() !== 'bot';
      const workingDirForModel = isLocalUserThread
        ? activeThread.workspaceKind === 'dialogue'
          ? ''
          : (activeThread.workingDir ?? activeThread.projectDir ?? '')
        : undefined;
      queuedModelSwitchesRef.current.set(targetThreadId, {
        executorId: activeThread.executorId,
        ...(workingDirForModel !== undefined ? { workingDirForModel } : {}),
        selection: next,
        catalog: catalogSnapshot,
      });
      if (!inFlightModelSwitchThreadsRef.current.has(targetThreadId)) {
        drainModelSwitchQueue(targetThreadId);
      } else {
        setSwitchingModelThreads((prev) => {
          if (prev.has(targetThreadId)) return prev;
          const nextSet = new Set(prev);
          nextSet.add(targetThreadId);
          return nextSet;
        });
      }
    },
    [
      activeThread.id,
      activeThread.executorId,
      activeThread.remoteHostId,
      activeThread.isBuddyThread,
      activeThread.isAutomationThread,
      activeThread.orcaRole,
      activeThread.source,
      activeThread.workspaceKind,
      activeThread.projectDir,
      activeThread.workingDir,
      canSwitchModel,
      drainModelSwitchQueue,
    ],
  );

  const threadPermissionHarness = useMemo(
    () => normalizeAgentKindToHarness(committedModelRoute.agentKind ?? activeThread.agentKind),
    [committedModelRoute.agentKind, activeThread.agentKind],
  );
  const supportedPermissionModes = useMemo(
    () =>
      getSupportedPermissionModes({
        harness: threadPermissionHarness,
        providerId: committedModelRoute.providerId ?? activeThread.providerId ?? null,
        agentDeviceId: committedModelRoute.agentDeviceId ?? activeThread.agentDeviceId ?? null,
        localDeviceId: activeThread.executorId,
        runnerMeta: threadRunnerMeta,
      }),
    [
      threadPermissionHarness,
      committedModelRoute.providerId,
      committedModelRoute.agentDeviceId,
      activeThread.providerId,
      activeThread.agentDeviceId,
      activeThread.executorId,
      threadRunnerMeta,
    ],
  );
  useEffect(() => {
    if ((!showPermissionMenu || !canSwitchPermission) && permissionPickerOpen) {
      setPermissionPickerOpen(false);
    }
  }, [showPermissionMenu, canSwitchPermission, permissionPickerOpen]);

  const clearThreadPermissionSwitchUi = useCallback((targetThreadId: string) => {
    setSwitchingPermissionThreads((prev) => {
      if (!prev.has(targetThreadId)) return prev;
      const next = new Set(prev);
      next.delete(targetThreadId);
      return next;
    });
    setOptimisticPermissionByThread((prev) => {
      if (!(targetThreadId in prev)) return prev;
      const next = { ...prev };
      delete next[targetThreadId];
      return next;
    });
  }, []);

  const drainPermissionSwitchQueue = useCallback(
    (targetThreadId: string) => {
      if (
        inFlightPermissionSwitchThreadsRef.current.has(targetThreadId) ||
        inFlightModelSwitchThreadsRef.current.has(targetThreadId)
      ) {
        return;
      }
      const queued = queuedPermissionSwitchesRef.current.get(targetThreadId);
      if (!queued) {
        clearThreadPermissionSwitchUi(targetThreadId);
        return;
      }
      queuedPermissionSwitchesRef.current.delete(targetThreadId);
      const setPermFn = onSetPermissionModeRef.current;
      if (!setPermFn) {
        clearThreadPermissionSwitchUi(targetThreadId);
        return;
      }
      inFlightPermissionSwitchThreadsRef.current.add(targetThreadId);
      void setPermFn(targetThreadId, queued.mode)
        .then(() => {
          if (queued.executorId) {
            void api.saveExecutorComposerPrefs(queued.executorId, {
              lastPermissionMode: queued.mode,
              ...(queued.workingDirForPref !== undefined
                ? {
                    lastPermissionModeForDir: {
                      workingDir: queued.workingDirForPref,
                      permissionMode: queued.mode,
                    },
                  }
                : {}),
            });
          }
        })
        .catch((err) => {
          if (mountedRef.current && activeThreadIdRef.current === targetThreadId) {
            setSendError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          inFlightPermissionSwitchThreadsRef.current.delete(targetThreadId);
          if (!mountedRef.current) return;
          if (queuedPermissionSwitchesRef.current.has(targetThreadId)) {
            drainPermissionSwitchQueue(targetThreadId);
          } else {
            clearThreadPermissionSwitchUi(targetThreadId);
            if (queuedModelSwitchesRef.current.has(targetThreadId)) {
              drainModelSwitchQueueRef.current(targetThreadId);
            }
          }
        });
    },
    [clearThreadPermissionSwitchUi],
  );
  drainPermissionSwitchQueueRef.current = drainPermissionSwitchQueue;

  const handleSelectPermissionMode = useCallback(
    (next: SharedPermissionMode) => {
      if (!canSwitchPermission || !onSetPermissionModeRef.current) return;
      if (next === displayedPermissionMode) return;
      const targetThreadId = activeThread.id;
      setOptimisticPermissionByThread((prev) => ({ ...prev, [targetThreadId]: next }));
      const isLocalUserThread =
        !activeThread.remoteHostId &&
        !activeThread.isBuddyThread &&
        !activeThread.isAutomationThread &&
        activeThread.orcaRole !== 'worker' &&
        activeThread.source?.trim().toLowerCase() !== 'bot';
      const workingDirForPref = isLocalUserThread
        ? activeThread.workspaceKind === 'dialogue'
          ? ''
          : (activeThread.projectDir ?? activeThread.workingDir ?? '')
        : undefined;
      queuedPermissionSwitchesRef.current.set(targetThreadId, {
        executorId: activeThread.executorId,
        ...(workingDirForPref !== undefined ? { workingDirForPref } : {}),
        mode: next,
      });
      setSendError(null);
      if (!inFlightPermissionSwitchThreadsRef.current.has(targetThreadId)) {
        setSwitchingPermissionThreads((prev) => {
          if (prev.has(targetThreadId)) return prev;
          const nextSet = new Set(prev);
          nextSet.add(targetThreadId);
          return nextSet;
        });
        drainPermissionSwitchQueue(targetThreadId);
      }
    },
    [
      activeThread.id,
      activeThread.executorId,
      activeThread.remoteHostId,
      activeThread.isBuddyThread,
      activeThread.isAutomationThread,
      activeThread.orcaRole,
      activeThread.source,
      activeThread.workspaceKind,
      activeThread.projectDir,
      activeThread.workingDir,
      canSwitchPermission,
      displayedPermissionMode,
      drainPermissionSwitchQueue,
    ],
  );

  const hasStreaming = Boolean(
    streaming.text ||
      streaming.thinking ||
      streaming.tools.length > 0 ||
      (streaming.timeline?.length ?? 0) > 0,
  );
  const isStreaming = isConfirmedStreamingState({
    inTurn,
    streamingHasContent: hasStreaming,
    awaitingTurnStart,
    inputProjection,
  });
  const stashedDrafts = stashedDraftsByThread[activeThread.id] ?? EMPTY_STASHED_DRAFTS;
  const hasAnyStashedDrafts = Object.values(stashedDraftsByThread).some((list) => list.length > 0);
  const useQueueDropdownMenu = isMobile || isCoarsePointer;
  const composerLocked = sending || withdrawingEditClientId !== null;

  const composerHasInput = Boolean(draft.trim()) || attachments.items.length > 0;

  // Feeds the pointer position to the dock's edge light; written straight to the element so
  // pointer movement never re-renders the thread.
  const handleComposerPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const box = composerBoxRef.current;
    if (e.pointerType !== 'mouse' || !box) return;
    const rect = box.getBoundingClientRect();
    box.style.setProperty('--nara-dock-x', `${Math.round(e.clientX - rect.left)}px`);
    box.style.setProperty('--nara-dock-y', `${Math.round(e.clientY - rect.top)}px`);
  }, []);

  const actionButton = resolveComposerActionButton({
    executorOnline: acceptsInput,
    creationPending,
    sending,
    switchingModel: switchingModel || switchingPermission,
    aborting,
    awaitingTurnStart,
    isStreaming,
    withdrawingEdit: withdrawingEditClientId !== null,
    hasText: Boolean(draft.trim()),
    readyAttachmentCount: attachments.readyAttachments.length,
    hasUploadingAttachments: attachments.hasUploading,
    hasFailedAttachments: attachments.hasFailed,
  });

  const useModEnterShortcut = !plainEnterSends || isTouchOnly;
  const activeSendShortcut = useModEnterShortcut ? shortcuts.sendMessage : 'Enter';
  const activeSendAriaShortcut = useModEnterShortcut
    ? formatShortcutForAria('Mod+Enter', detectIsMac())
    : 'Enter';

  const sendTooltip: { label: string; shortcut: string | null; ariaShortcut: string | null } =
    attachments.hasUploading
      ? { label: t('composer.attachPendingSend'), shortcut: null, ariaShortcut: null }
      : attachments.hasFailed
        ? { label: t('composer.attachFailedSend'), shortcut: null, ariaShortcut: null }
        : !isStreaming && awaitingTurnStart
          ? { label: t('thread.awaitingStartTitle'), shortcut: null, ariaShortcut: null }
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

  const focusComposerEnd = useCallback(() => {
    if (coveredRef.current) return;
    window.requestAnimationFrame(() => {
      if (coveredRef.current) return;
      composerRef.current?.focus('end');
    });
  }, []);

  const restoreTopStashedOrClear = useCallback(
    (
      targetThreadId: string,
      targetExecutorId: string,
      focusAfter = true,
      opts?: { expectedRev?: number | null; scope?: string; hydrateIfDiverged?: boolean },
    ) => {
      const scope = opts?.scope ?? accountScopeRef.current;
      const isViewingTarget = mountedRef.current && activeThreadIdRef.current === targetThreadId;
      // If another window edited the shared draft while our send or queued edit was in flight,
      // preserve those newer edits instead of clobbering them with an older stash or empty draft.
      if (scope && typeof opts?.expectedRev === 'number') {
        const currentShared = threadDraftSync.getDraft(scope, targetThreadId);
        if (currentShared.rev !== opts.expectedRev) {
          if (opts.hydrateIfDiverged && isViewingTarget) {
            setDraft(currentShared.text);
            lastSyncedAttachmentsKeyRef.current = currentShared.attachments.map((a) => a.path).join('\u0000');
            attachments.syncReadyAttachments(currentShared.attachments, targetExecutorId);
            const nextStashed = deserializeStashedDrafts(currentShared.stashedDrafts);
            setStashedDraftsByThread((prev) => {
              const next = { ...prev };
              if (nextStashed.length > 0) next[targetThreadId] = nextStashed;
              else delete next[targetThreadId];
              return next;
            });
            if (focusAfter) focusComposerEnd();
          }
          return;
        }
      }
      const currentStack = stashedDraftsRef.current[targetThreadId] ?? EMPTY_STASHED_DRAFTS;
      const { restored, remaining } = popStashedDraft(currentStack);
      if (restored) {
        const restoredAtts = restored.attachments.map((a) => a.uploaded);
        if (scope && typeof opts?.expectedRev === 'number') {
          const res = threadDraftSync.updateDraftIfRevisionMatches(
            scope,
            targetThreadId,
            opts.expectedRev,
            {
              text: restored.text,
              attachments: restoredAtts,
              stashedDrafts: serializeStashedDrafts(remaining),
            },
            { immediatePersist: true },
          );
          if (!res.applied) return;
        } else if (scope) {
          threadDraftSync.updateDraft(
            scope,
            targetThreadId,
            {
              text: restored.text,
              attachments: restoredAtts,
              stashedDrafts: serializeStashedDrafts(remaining),
            },
            { immediatePersist: true },
          );
        }
        if (mountedRef.current) {
          setStashedDraftsByThread((prev) => {
            const next = { ...prev };
            if (remaining.length > 0) next[targetThreadId] = remaining;
            else delete next[targetThreadId];
            return next;
          });
        }
        if (isViewingTarget) {
          setDraft(restored.text);
          lastSyncedAttachmentsKeyRef.current = restoredAtts.map((a) => a.path).join('\u0000');
          attachments.restoreReadyAttachments(restored.attachments, targetExecutorId, {
            reupload: Boolean(restored.reuploadOnRestore),
          });
          if (restored.sendClientId) pendingSendClientIdRef.current = restored.sendClientId;
          if (focusAfter) focusComposerEnd();
        }
      } else {
        if (scope && typeof opts?.expectedRev === 'number') {
          const res = threadDraftSync.updateDraftIfRevisionMatches(
            scope,
            targetThreadId,
            opts.expectedRev,
            { text: '', attachments: [], stashedDrafts: [] },
            { immediatePersist: true },
          );
          if (!res.applied) return;
        } else if (scope) {
          threadDraftSync.updateDraft(
            scope,
            targetThreadId,
            { text: '', attachments: [], stashedDrafts: [] },
            { immediatePersist: true },
          );
        }
        if (isViewingTarget) {
          setDraft('');
          composerRef.current?.clear();
          lastSyncedAttachmentsKeyRef.current = '';
          attachments.clearAll({ discardRemote: false });
        }
      }
    },
    [attachments, focusComposerEnd],
  );

  // When a floating overlay covers this chat, dismiss transient popovers/lightboxes and
  // release any transient attachment-fetch edit lock so queued turns are never stalled behind it.
  useEffect(() => {
    if (!covered) return;
    setLightboxImage(null);
    setFilePreview(null);
    setModelPickerOpen(false);
    setPermissionPickerOpen(false);
    setOpenQueueMenu(null);

    editAbortControllerRef.current?.abort();
    editAbortControllerRef.current = null;
    const pendingLock = pendingTempLockRef.current;
    if (pendingLock) {
      pendingTempLockRef.current = null;
      const lockKey = `${pendingLock.threadId}::${pendingLock.clientId}`;
      void onSetQueuedInputEditLockRef.current
        ?.(pendingLock.threadId, pendingLock.clientId, false)
        .catch(() => {
          uncertainEditLocksRef.current.set(lockKey, {
            threadId: pendingLock.threadId,
            clientId: pendingLock.clientId,
          });
        });
    }
  }, [covered]);

  const handleSubmit = async () => {
    if (
      switchingModel ||
      switchingPermission ||
      inFlightModelSwitchThreadsRef.current.has(activeThread.id) ||
      inFlightPermissionSwitchThreadsRef.current.has(activeThread.id) ||
      queuedPermissionSwitchesRef.current.has(activeThread.id)
    ) {
      return;
    }
    if (actionButton.kind !== 'send' || actionButton.disabled) return;
    const rawText = draft.trim();
    const ready = attachments.readyAttachments;
    if (!rawText && ready.length === 0) return;
    const targetThreadId = activeThread.id;
    const targetExecutorId = activeThread.executorId;
    const submittedScope = accountScopeRef.current;
    const submittedDraftRev = submittedScope
      ? threadDraftSync.getDraft(submittedScope, targetThreadId).rev
      : null;
    const effectiveMode = isStreaming ? 'enqueue' : 'send';
    const clientId = pendingSendClientIdRef.current ?? randomUuid();
    pendingSendClientIdRef.current = clientId;
    uncertainUnsentErrorRef.current = null;
    const submittedDraft = draft;
    const submittedAttachments = attachments.items.flatMap((item) =>
      item.status === 'ready' && item.uploaded ? [{ file: item.file, uploaded: item.uploaded }] : [],
    );
    const pendingKey = `${submittedScope ?? ''}\u0000${targetThreadId}`;
    const showPendingSend = (text: string, slashCommandRanges?: readonly { start: number; end: number }[]) => {
      const pending = createPendingSend({
        clientId,
        mode: effectiveMode,
        text,
        attachments: ready,
        slashCommandRanges,
      });
      updatePendingSends(pendingKey, (list) => [
        ...list.filter((entry) => entry.clientId !== clientId),
        ...(pending ? [pending] : []),
      ]);
    };
    const dropPendingSend = () =>
      updatePendingSends(pendingKey, (list) =>
        list.some((entry) => entry.clientId === clientId)
          ? list.filter((entry) => entry.clientId !== clientId)
          : list,
      );
    const isViewingTarget = () =>
      mountedRef.current &&
      activeThreadIdRef.current === targetThreadId &&
      accountScopeRef.current === submittedScope;
    const submittedFields = submittedScope ? threadDraftSync.getDraft(submittedScope, targetThreadId).fields : undefined;
    const restoreSubmittedDraft = (keepSendId = true) => {
      if (!mountedRef.current || accountScopeRef.current !== submittedScope) return;
      const viewing = activeThreadIdRef.current === targetThreadId;
      const shared = submittedScope ? threadDraftSync.getDraft(submittedScope, targetThreadId) : null;
      const sharedChanged =
        shared !== null &&
        (shared.text !== submittedDraft ||
          shared.attachments.map((a) => a.path).join('\u0000') !== ready.map((a) => a.path).join('\u0000'));
      if (!viewing && shared && !sharedChanged) return;
      sendingRef.current = false;
      if (!viewing && shared && submittedScope && (shared.text.trim().length > 0 || shared.attachments.length > 0)) {
        threadDraftSync.updateDraft(
          submittedScope,
          targetThreadId,
          {
            stashedDrafts: serializeStashedDrafts(
              pushStashedDraft(deserializeStashedDrafts(shared.stashedDrafts), {
                id: randomUuid(),
                text: submittedDraft,
                attachments: submittedAttachments,
                createdAt: Date.now(),
                ...(keepSendId ? { sendClientId: clientId } : { reuploadOnRestore: true }),
              }),
            ),
          },
          { immediatePersist: true },
        );
        return;
      }
      const composerHadWork = viewing && hasDraftContent(draftRef.current, attachmentsItemsRef.current);
      applyWithdrawnPromptToDraft({
        threadId: targetThreadId,
        executorId: targetExecutorId,
        scope: submittedScope ?? undefined,
        text: submittedDraft,
        attachments: submittedAttachments,
        focusAfter: viewing,
        fromRecovery: sharedChanged,
        ...(keepSendId ? { sendClientId: clientId } : { reuploadOnRestore: true }),
      });
      pendingSendClientIdRef.current = viewing && !(sharedChanged && composerHadWork) ? clientId : null;
    };
    const settleAccepted = () => {
      attachments.endSubmission(ready, { accepted: true });
      if (pendingSendClientIdRef.current === clientId) pendingSendClientIdRef.current = null;
      const revBeforeSettle = submittedScope ? threadDraftSync.getDraft(submittedScope, targetThreadId).rev : null;
      restoreTopStashedOrClear(targetThreadId, targetExecutorId, true, {
        expectedRev: submittedDraftRev,
        scope: submittedScope,
      });
      const sharedAfterSettle = submittedScope ? threadDraftSync.getDraft(submittedScope, targetThreadId) : null;
      if (
        submittedScope &&
        sharedAfterSettle &&
        sharedAfterSettle.rev === revBeforeSettle &&
        sharedAfterSettle.fields?.text.rev === submittedFields?.text.rev &&
        sharedAfterSettle.fields?.attachments.rev === submittedFields?.attachments.rev
      ) {
        if (isViewingTarget()) {
          restoreTopStashedOrClear(targetThreadId, targetExecutorId, true, {
            expectedRev: sharedAfterSettle.rev,
            scope: submittedScope,
          });
        } else {
          threadDraftSync.updateDraft(
            submittedScope,
            targetThreadId,
            { text: '', attachments: [] },
            { immediatePersist: true },
          );
        }
      }
    };
    setSending(true);
    sendingRef.current = true;
    setSendError(null);
    nearBottomRef.current = true;
    attachments.beginSubmission(ready);
    inFlightSubmissionRef.current = {
      scope: submittedScope,
      threadId: targetThreadId,
      clientId,
      text: submittedDraft,
      attachmentsKey: ready.map((a) => a.path).join('\u0000'),
    };
    draftRef.current = '';
    setDraft('');
    composerRef.current?.clear();
    lastSyncedAttachmentsKeyRef.current = '';
    attachments.clearAll({ discardRemote: false });
    showPendingSend(rawText);
    try {
      const resolvedSend = rawText ? await slash.resolveSendPayload(rawText) : { text: '' };
      if (
        resolvedSend.cancelled ||
        !mountedRef.current ||
        activeThreadIdRef.current !== targetThreadId ||
        accountScopeRef.current !== submittedScope
      ) {
        attachments.endSubmission(ready, { accepted: false });
        dropPendingSend();
        restoreSubmittedDraft();
        return;
      }
      const text = resolvedSend.text;
      if (text !== rawText || resolvedSend.slashCommandRanges) {
        showPendingSend(text, resolvedSend.slashCommandRanges);
      }
      await onSend(text, effectiveMode, ready, {
        clientId,
        ...(resolvedSend.slashCommandRanges ? { slashCommandRanges: resolvedSend.slashCommandRanges } : {}),
      });
      updatePendingSends(pendingKey, (list) =>
        list.some((entry) => entry.clientId === clientId)
          ? list.map((entry) => (entry.clientId === clientId ? { ...entry, acked: true } : entry))
          : list,
      );
      window.setTimeout(dropPendingSend, ACKED_PENDING_SEND_TTL_MS);
      settleAccepted();
      if (isViewingTarget()) {
        scrollToBottom('auto');
      }
    } catch (err) {
      dropPendingSend();
      if (
        historyConfirmedSendsRef.current.has(`${pendingKey}\u0000${clientId}`) ||
        (isViewingTarget() && messagesRef.current.some((m) => Boolean(m.id) && m.clientId === clientId))
      ) {
        settleAccepted();
        return;
      }
      const viewing = isViewingTarget();
      const msg = err instanceof Error ? err.message : String(err);
      const cancelledByStop =
        err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP';
      const isUncertainTimeout = isUncertainDeliveryError(err);
      const retainedUnsent =
        err &&
        typeof err === 'object' &&
        (err as { code?: unknown }).code === INPUT_RETAINED_UNSENT_ERROR_CODE;
      attachments.endSubmission(ready, {
        accepted: false,
        keepProtected: isUncertainTimeout || Boolean(retainedUnsent),
      });
      if (submittedScope) {
        const currentStashed = stashedDraftsRef.current[targetThreadId] ?? EMPTY_STASHED_DRAFTS;
        const syncedStashed = threadDraftSync.getDraft(submittedScope, targetThreadId).stashedDrafts;
        if (currentStashed.length !== syncedStashed.length) {
          threadDraftSync.updateDraft(
            submittedScope,
            targetThreadId,
            { stashedDrafts: serializeStashedDrafts(currentStashed) },
            { immediatePersist: true },
          );
        }
      }
      restoreSubmittedDraft(!retainedUnsent);
      if (retainedUnsent) {
        if (pendingSendClientIdRef.current === clientId) invalidatePendingSend();
        if (viewing) {
          setSendError(t('thread.unsentLabel'));
        }
      } else if (!cancelledByStop && viewing) {
        setSendError(msg);
      }
    } finally {
      if (inFlightSubmissionRef.current?.threadId === targetThreadId) inFlightSubmissionRef.current = null;
      historyConfirmedSendsRef.current.delete(`${pendingKey}\u0000${clientId}`);
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleAbort = async () => {
    if (aborting || !activeThread.executorOnline) return;
    setAborting(true);
    setSendError(null);
    try {
      await onAbort();
    } catch (err) {
      const cancelledByStop =
        err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP';
      if (!cancelledByStop) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setAborting(false);
    }
  };

  const applyWithdrawnPromptToDraft = useCallback(
    (opts: ApplyWithdrawnPromptArgs) => {
      const uploadedAttachments = opts.attachments.map((entry) => entry.uploaded);
      const stillViewingTarget = mountedRef.current && activeThreadIdRef.current === opts.threadId;

      if (stillViewingTarget) {
        const currentText = draftRef.current;
        const hasNonReadyAttachments = attachmentsItemsRef.current.some(
          (entry) => entry.status !== 'ready',
        );
        const hasAnyActiveComposerWork =
          currentText.trim().length > 0 || attachmentsItemsRef.current.length > 0;
        // Never abort in-flight/failed uploads, and during background receipt recovery never
        // interrupt active typing; stash the withdrawn prompt cleanly instead.
        if (hasNonReadyAttachments || (opts.fromRecovery && hasAnyActiveComposerWork)) {
          const recoveredStash: StashedComposerDraft = {
            id: randomUuid(),
            text: opts.text,
            attachments: opts.attachments,
            createdAt: Date.now(),
            ...(opts.sendClientId ? { sendClientId: opts.sendClientId } : {}),
            ...(opts.reuploadOnRestore ? { reuploadOnRestore: true } : {}),
          };
          const nextStashed = pushStashedDraft(
            stashedDraftsRef.current[opts.threadId] ?? EMPTY_STASHED_DRAFTS,
            recoveredStash,
          );
          stashedDraftsRef.current = {
            ...stashedDraftsRef.current,
            [opts.threadId]: nextStashed,
          };
          setStashedDraftsByThread((prev) => ({
            ...prev,
            [opts.threadId]: nextStashed,
          }));
          // Defer threadDraftSync persistence while a send is in flight so bumping `rev`
          // cannot block `restoreTopStashedOrClear` from clearing the sent draft and popping
          // this stashed prompt on completion.
          if (opts.scope && !sendingRef.current) {
            threadDraftSync.updateDraft(
              opts.scope,
              opts.threadId,
              { stashedDrafts: serializeStashedDrafts(nextStashed) },
              { immediatePersist: true },
            );
          }
          return;
        }
        const currentReadyAttachments = attachmentsItemsRef.current
          .filter((entry) => entry.status === 'ready' && entry.uploaded !== null)
          .map((entry) => ({ file: entry.file, uploaded: entry.uploaded! }));
        const hadUncertainPendingSend = pendingSendClientIdRef.current !== null;
        let nextStashed = stashedDraftsRef.current[opts.threadId] ?? EMPTY_STASHED_DRAFTS;
        if (hasDraftContent(currentText, currentReadyAttachments)) {
          const stashed: StashedComposerDraft = {
            id: randomUuid(),
            text: currentText,
            attachments: currentReadyAttachments,
            createdAt: Date.now(),
            ...(hadUncertainPendingSend ? { reuploadOnRestore: true } : {}),
          };
          nextStashed = pushStashedDraft(nextStashed, stashed);
          stashedDraftsRef.current = {
            ...stashedDraftsRef.current,
            [opts.threadId]: nextStashed,
          };
          setStashedDraftsByThread((prev) => ({
            ...prev,
            [opts.threadId]: nextStashed,
          }));
        }
        pendingSendClientIdRef.current = null;
        draftRef.current = opts.text;
        setDraft(opts.text);
        lastSyncedAttachmentsKeyRef.current = uploadedAttachments.map((a) => a.path).join('\u0000');
        attachmentsItemsRef.current = opts.attachments.map(({ file, uploaded }) => ({
          localId: uploaded.path,
          file,
          name: uploaded.name || uploaded.originalName || 'file',
          size: uploaded.size || file?.size || 0,
          category: uploaded.category,
          previewUrl: null,
          status: 'ready',
          progress: 1,
          error: null,
          uploaded,
          targetDeviceId: opts.executorId,
        }));
        restoreReadyAttachmentsRef.current(opts.attachments, opts.executorId);
        if (opts.scope) {
          threadDraftSync.updateDraft(
            opts.scope,
            opts.threadId,
            {
              text: opts.text,
              attachments: uploadedAttachments,
              stashedDrafts: serializeStashedDrafts(nextStashed),
            },
            { immediatePersist: true },
          );
        }
        if (opts.focusAfter !== false) {
          focusComposerEnd();
        }
      } else if (!mountedRef.current && activeThreadViewApplyWithdrawn?.(opts)) {
        return;
      } else if (opts.scope) {
        const existingSynced = threadDraftSync.getDraft(opts.scope, opts.threadId);
        let nextStashed = deserializeStashedDrafts(existingSynced.stashedDrafts);
        if (existingSynced.text.trim() || existingSynced.attachments.length > 0) {
          nextStashed = pushStashedDraft(nextStashed, {
            id: randomUuid(),
            text: existingSynced.text,
            attachments: existingSynced.attachments.map((uploaded) => ({ file: null, uploaded })),
            createdAt: Date.now(),
          });
        }
        threadDraftSync.updateDraft(
          opts.scope,
          opts.threadId,
          {
            text: opts.text,
            attachments: uploadedAttachments,
            stashedDrafts: serializeStashedDrafts(nextStashed),
          },
          { immediatePersist: true },
        );
      }
    },
    [focusComposerEnd],
  );

  useEffect(() => {
    const handler = (opts: ApplyWithdrawnPromptArgs): boolean => {
      if (!mountedRef.current || activeThreadIdRef.current !== opts.threadId) return false;
      applyWithdrawnPromptToDraft({ ...opts, fromRecovery: true });
      return true;
    };
    activeThreadViewApplyWithdrawn = handler;
    return () => {
      if (activeThreadViewApplyWithdrawn === handler) {
        activeThreadViewApplyWithdrawn = null;
      }
    };
  }, [applyWithdrawnPromptToDraft]);

  // Reconcile any uncertain queue withdrawals (whose remove reply timed out or disconnected)
  // when connectivity returns or the queued item leaves pendingQueue, using Desktop's durable
  // delivery receipt before making the recovered prompt sendable as a draft.
  const pendingQueueIdsKey = inputProjection
    ? inputProjection.pendingQueue.map((item) => item.clientId).join('\u0000')
    : '';
  const unsentClientIdsKey = (inputProjection?.unsentInputs ?? [])
    .map((entry) => entry.item.clientId)
    .join('\u0000');
  const retainedSeenAtRef = useRef(new Map<string, number>());
  for (const entry of inputProjection?.unsentInputs ?? []) {
    retainedSeenAtRef.current.set(`${activeThread.id}::${entry.item.clientId}`, Date.now());
  }
  const retainedSince = (key: string, since: number) =>
    (retainedSeenAtRef.current.get(key) ?? Number.NEGATIVE_INFINITY) >= since;
  useEffect(() => {
    if (!activeThread.executorOnline) {
      // Clear per-connection check markers so reconnect performs a fresh receipt check.
      reconciledQueueStateRef.current.clear();
      return;
    }
    if (!onGetQueuedInputReceiptRef.current) return;
    const scope = accountScopeRef.current;
    const stored = loadPendingWithdrawals(scope);
    for (const rec of stored) {
      const key = `${rec.threadId}::${rec.clientId}`;
      if (!uncertainWithdrawalsRef.current.has(key)) {
        uncertainWithdrawalsRef.current.set(key, rec);
      }
    }
    const pendingSet = new Set(pendingQueueIdsKey ? pendingQueueIdsKey.split('\u0000') : []);
    const retireRetained = (key: string, rec: PendingQueueWithdrawalRecord) => {
      uncertainWithdrawalsRef.current.delete(key);
      reconciledQueueStateRef.current.delete(key);
      if (
        !claimWithdrawalConsumption(rec.scope ?? scope, rec.threadId, rec.clientId, rec.withdrawalId)
      ) {
        return;
      }
      for (const att of rec.freshlyUploaded) {
        void api.discardUploadedAttachment(att);
      }
    };
    for (const [key, rec] of uncertainWithdrawalsRef.current.entries()) {
      if (rec.threadId !== activeThread.id) continue;
      if (withdrawingEditClientId === rec.clientId) continue;
      if (retainedSince(key, rec.createdAt)) {
        retireRetained(key, rec);
        continue;
      }
      if (sending || reconcilingWithdrawalsRef.current.has(key)) continue;
      const inQueueNow = pendingSet.has(rec.clientId);
      const stateToken = `${activeThread.id}:${inQueueNow ? 'in' : 'out'}`;
      if (reconciledQueueStateRef.current.get(key) === stateToken) continue;
      reconcilingWithdrawalsRef.current.add(key);
      reconciledQueueStateRef.current.set(key, stateToken);
      void onGetQueuedInputReceiptRef.current(rec.threadId, rec.clientId, {
        hadEditLock: rec.hadEditLock,
        sinceTimestamp: rec.createdAt,
      })
        .then((receipt) => {
          if (uncertainWithdrawalsRef.current.get(key) !== rec) return;
          if (
            retainedSince(key, rec.createdAt) ||
            receipt.inputProjection?.unsentInputs?.some((entry) => entry.item.clientId === rec.clientId)
          ) {
            retireRetained(key, rec);
            return;
          }
          if (receipt.state === 'removed') {
            uncertainWithdrawalsRef.current.delete(key);
            reconciledQueueStateRef.current.delete(key);
            if (
              !claimWithdrawalConsumption(
                rec.scope ?? scope,
                rec.threadId,
                rec.clientId,
                rec.withdrawalId,
              )
            ) {
              return;
            }
            applyWithdrawnPromptToDraft({
              threadId: rec.threadId,
              executorId: rec.executorId,
              scope: rec.scope ?? scope,
              text: rec.text,
              attachments: rec.attachments.map((uploaded) => ({ file: null, uploaded })),
              focusAfter: false,
              fromRecovery: true,
            });
            return;
          }
          if (receipt.state === 'accepted') {
            uncertainWithdrawalsRef.current.delete(key);
            reconciledQueueStateRef.current.delete(key);
            clearPendingWithdrawal(rec.scope ?? scope, rec.threadId, rec.clientId);
            for (const att of rec.freshlyUploaded) {
              void api.discardUploadedAttachment(att);
            }
            return;
          }
          if (receipt.state === 'pending') {
            // A timed-out remove may still complete on Desktop afterward; keep the recovery
            // record parked until the item leaves pendingQueue, and ensure no stale edit lock
            // stalls the queue in the meantime.
            reconciledQueueStateRef.current.set(key, `${activeThread.id}:in`);
            const lockKey = `${rec.threadId}::${rec.clientId}`;
            void onSetQueuedInputEditLockRef.current
              ?.(rec.threadId, rec.clientId, false)
              .catch(() => {
                uncertainEditLocksRef.current.set(lockKey, {
                  threadId: rec.threadId,
                  clientId: rec.clientId,
                });
              });
          }
        })
        .catch(() => {
          // Allow retry once connectivity or queue state changes again.
          reconciledQueueStateRef.current.delete(key);
        })
        .finally(() => {
          reconcilingWithdrawalsRef.current.delete(key);
        });
    }
  }, [
    activeThread.executorOnline,
    activeThread.id,
    pendingQueueIdsKey,
    unsentClientIdsKey,
    sending,
    withdrawingEditClientId,
    applyWithdrawnPromptToDraft,
  ]);

  const handleEditQueuedItem = async (item: QueuedInputItem) => {
    if (
      item.synthetic ||
      item.nonEditable ||
      !onWithdrawQueuedInput ||
      !activeThread.executorOnline ||
      sending ||
      withdrawingEditClientId !== null ||
      removingClientId !== null ||
      steeringClientId !== null
    ) {
      return;
    }
    if (attachments.hasUploading) {
      setSendError(t('composer.attachPendingSend'));
      return;
    }
    if (attachments.hasFailed) {
      setSendError(t('composer.attachFailedSend'));
      return;
    }
    setInteractionsCollapsed(true);
    const targetThreadId = activeThread.id;
    const targetExecutorId = activeThread.executorId;
    const editScope = accountScopeRef.current;
    const pendingToken = { threadId: targetThreadId, clientId: item.clientId };
    const lockKey = `${targetThreadId}::${item.clientId}`;
    // Keep any prior parked recovery record (and its pre-uploaded attachments) intact until
    // Desktop confirms the item is still queued and our replacement capture is ready.
    const priorPending =
      uncertainWithdrawalsRef.current.get(lockKey) ??
      loadPendingWithdrawals(editScope).find(
        (entry) => entry.threadId === targetThreadId && entry.clientId === item.clientId,
      ) ??
      null;
    const abortController = new AbortController();
    editAbortControllerRef.current = abortController;
    let maybeLocked = false;
    let hadEditLock = false;
    const freshlyUploaded: NaraSerializedAttachment[] = [];
    let keepFreshlyUploaded = false;
    let withdrawalIssued = false;
    let pendingRecord: PendingQueueWithdrawalRecord | null = null;
    setOpenQueueMenu(null);
    setWithdrawingEditClientId(item.clientId);
    setSendError(null);
    try {
      let sourceItem = item;
      if (onSetQueuedInputEditLock) {
        // Briefly freeze the queued row so we read its authoritative latest revision from
        // Desktop and prevent dispatch while capturing any Desktop-managed attachments.
        pendingTempLockRef.current = pendingToken;
        maybeLocked = true;
        const lockedProjection = await onSetQueuedInputEditLock(targetThreadId, item.clientId, true);
        if (
          abortController.signal.aborted ||
          pendingTempLockRef.current !== pendingToken ||
          !mountedRef.current ||
          activeThreadIdRef.current !== targetThreadId ||
          coveredRef.current
        ) {
          return;
        }
        const lockedRow = lockedProjection?.pendingQueue.find(
          (entry) => entry.clientId === item.clientId,
        );
        const isSteeringNow = Boolean(
          lockedProjection?.steeringQueueClientIds?.includes(item.clientId),
        );
        if (
          !lockedRow ||
          isSteeringNow ||
          lockedRow.synthetic ||
          lockedRow.nonEditable ||
          resolveQueuePauseState(lockedProjection).rowsLocked
        ) {
          if (priorPending) {
            // Re-enable background receipt reconciliation in case the earlier withdrawal
            // already completed on Desktop while this UI still showed the stale row.
            uncertainWithdrawalsRef.current.set(lockKey, priorPending);
            reconciledQueueStateRef.current.delete(lockKey);
          }
          return;
        }
        hadEditLock = Boolean(lockedProjection?.queueEditLocks?.includes(item.clientId));
        sourceItem = lockedRow;
      }

      const preparedAttachments: Array<{ file: File | null; uploaded: NaraSerializedAttachment }> = [];
      for (const fileRef of sourceItem.files ?? []) {
        if (abortController.signal.aborted) return;
        const managedUrl = getManagedDesktopAttachmentUrl(fileRef);
        if (managedUrl) {
          const fetched = await api.fetchRemoteMedia(targetExecutorId, managedUrl, {
            thumbnail: false,
            sha256: fileRef.sha256 || undefined,
            signal: abortController.signal,
          });
          let blob: Blob;
          try {
            const response = await fetch(fetched.url, { signal: abortController.signal });
            if (!response.ok) {
              throw new Error(`Failed to capture queued attachment (${response.status})`);
            }
            blob = await response.blob();
          } finally {
            fetched.revoke?.();
          }
          if (abortController.signal.aborted) return;
          const fileName = fileRef.originalName || fileRef.name || 'attachment';
          const mimeType =
            fileRef.mimeType || fetched.mimeType || blob.type || 'application/octet-stream';
          const localFile = new File([blob], fileName, { type: mimeType });
          // Pre-upload a fresh copy BEFORE removing Desktop's queued row so navigating away
          // or refreshing after withdrawal never loses the attachment.
          const reuploaded = await api.uploadAttachment(targetExecutorId, localFile, {
            signal: abortController.signal,
          });
          freshlyUploaded.push(reuploaded);
          preparedAttachments.push({ file: localFile, uploaded: reuploaded });
        } else {
          preparedAttachments.push({ file: null, uploaded: fileRef });
        }
      }

      if (
        abortController.signal.aborted ||
        (onSetQueuedInputEditLock && pendingTempLockRef.current !== pendingToken) ||
        !mountedRef.current ||
        activeThreadIdRef.current !== targetThreadId ||
        coveredRef.current
      ) {
        return;
      }

      pendingRecord = {
        withdrawalId: randomUuid(),
        threadId: targetThreadId,
        executorId: targetExecutorId,
        clientId: sourceItem.clientId,
        text: sourceItem.text,
        attachments: preparedAttachments.map((entry) => entry.uploaded),
        freshlyUploaded: [...freshlyUploaded],
        hadEditLock,
        scope: editScope,
        createdAt: Date.now(),
      };
      savePendingWithdrawal(pendingRecord);
      if (priorPending) {
        uncertainWithdrawalsRef.current.delete(lockKey);
        reconciledQueueStateRef.current.delete(lockKey);
        for (const att of priorPending.freshlyUploaded) {
          void api.discardUploadedAttachment(att);
        }
      }
      withdrawalIssued = true;

      // Withdraw from Desktop's queue immediately so the prompt cannot be dispatched
      // while the user edits it in the composer.
      const { removed } = await onWithdrawQueuedInput(targetThreadId, sourceItem.clientId, {
        hadEditLock,
      });
      uncertainWithdrawalsRef.current.delete(lockKey);
      reconciledQueueStateRef.current.delete(lockKey);
      if (!removed) {
        clearPendingWithdrawal(editScope, targetThreadId, sourceItem.clientId);
        return;
      }
      // Successful maker:input:remove on Desktop clears any edit lock for this clientId.
      maybeLocked = false;
      keepFreshlyUploaded = true;
      if (pendingTempLockRef.current === pendingToken) {
        pendingTempLockRef.current = null;
      }

      if (
        !claimWithdrawalConsumption(
          editScope,
          targetThreadId,
          sourceItem.clientId,
          pendingRecord.withdrawalId,
        )
      ) {
        return;
      }

      applyWithdrawnPromptToDraft({
        threadId: targetThreadId,
        executorId: targetExecutorId,
        scope: editScope,
        text: sourceItem.text,
        attachments: preparedAttachments,
      });
    } catch (err) {
      if (abortController.signal.aborted && !withdrawalIssued) {
        return;
      }
      if (withdrawalIssued && pendingRecord) {
        const alreadyUnconfirmed =
          err &&
          typeof err === 'object' &&
          (err as { code?: unknown }).code === 'WITHDRAWAL_UNCONFIRMED';
        // The withdraw reply was lost or errored; reconcile via Desktop's durable delivery
        // receipt before deciding whether to restore the prompt or discard fresh uploads.
        const receipt =
          !alreadyUnconfirmed && onGetQueuedInputReceiptRef.current
            ? await onGetQueuedInputReceiptRef.current(targetThreadId, pendingRecord.clientId, {
                hadEditLock: pendingRecord.hadEditLock,
                sinceTimestamp: pendingRecord.createdAt,
              }).catch(() => null)
            : null;
        const retainedClientId = pendingRecord.clientId;
        const retainedByHost =
          retainedSince(`${targetThreadId}::${retainedClientId}`, pendingRecord.createdAt) ||
          Boolean(
            receipt?.inputProjection?.unsentInputs?.some(
              (entry) => entry.item.clientId === retainedClientId,
            ),
          );
        if (receipt?.state === 'removed' && !retainedByHost) {
          uncertainWithdrawalsRef.current.delete(lockKey);
          reconciledQueueStateRef.current.delete(lockKey);
          maybeLocked = false;
          keepFreshlyUploaded = true;
          if (
            claimWithdrawalConsumption(
              editScope,
              targetThreadId,
              pendingRecord.clientId,
              pendingRecord.withdrawalId,
            )
          ) {
            applyWithdrawnPromptToDraft({
              threadId: targetThreadId,
              executorId: targetExecutorId,
              scope: editScope,
              text: pendingRecord.text,
              attachments: pendingRecord.attachments.map((uploaded) => ({ file: null, uploaded })),
            });
          }
          return;
        }
        if (retainedByHost) {
          uncertainWithdrawalsRef.current.delete(lockKey);
          reconciledQueueStateRef.current.delete(lockKey);
          keepFreshlyUploaded = !claimWithdrawalConsumption(
            editScope,
            targetThreadId,
            pendingRecord.clientId,
            pendingRecord.withdrawalId,
          );
        } else if (receipt?.state === 'accepted') {
          clearPendingWithdrawal(editScope, targetThreadId, pendingRecord.clientId);
          uncertainWithdrawalsRef.current.delete(lockKey);
          reconciledQueueStateRef.current.delete(lockKey);
        } else {
          // Either the host is unreachable or the row is still `pending` while a timed-out
          // remove could still complete asynchronously; park the recovery record and retain
          // fresh uploads until a terminal receipt (`removed` or `accepted`) arrives.
          // Only cache the checked marker when `pending` is confirmed; clear it on failed /
          // unknown receipts so subsequent recovery triggers can re-query immediately.
          uncertainWithdrawalsRef.current.set(lockKey, pendingRecord);
          if (receipt?.state === 'pending') {
            reconciledQueueStateRef.current.set(lockKey, `${targetThreadId}:in`);
          } else {
            reconciledQueueStateRef.current.delete(lockKey);
          }
          keepFreshlyUploaded = true;
        }
      }
      const cancelledByStop =
        err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP';
      if (!cancelledByStop && mountedRef.current && activeThreadIdRef.current === targetThreadId) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (editAbortControllerRef.current === abortController) {
        editAbortControllerRef.current = null;
      }
      if (!keepFreshlyUploaded && freshlyUploaded.length > 0) {
        for (const att of freshlyUploaded) {
          void api.discardUploadedAttachment(att);
        }
      }
      if (pendingTempLockRef.current === pendingToken) {
        pendingTempLockRef.current = null;
      }
      if (maybeLocked) {
        uncertainEditLocksRef.current.set(lockKey, {
          threadId: targetThreadId,
          clientId: item.clientId,
        });
        void onSetQueuedInputEditLockRef.current
          ?.(targetThreadId, item.clientId, false)
          .then((proj) => {
            if (!proj?.queueEditLocks?.includes(item.clientId)) {
              uncertainEditLocksRef.current.delete(lockKey);
            }
          })
          .catch(() => undefined);
      }
      if (mountedRef.current) {
        setWithdrawingEditClientId((prev) => (prev === item.clientId ? null : prev));
      }
    }
  };

  const handleRemoveQueuedItem = async (item: QueuedInputItem) => {
    if (
      !onRemoveQueuedInput ||
      !activeThread.executorOnline ||
      removingClientId !== null ||
      withdrawingEditClientId !== null ||
      steeringClientId !== null
    ) {
      return;
    }
    const targetThreadId = activeThread.id;
    setOpenQueueMenu(null);
    setRemovingClientId(item.clientId);
    setSendError(null);
    try {
      await onRemoveQueuedInput(item.clientId);
    } catch (err) {
      const cancelledByStop =
        err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP';
      if (!cancelledByStop && mountedRef.current && activeThreadIdRef.current === targetThreadId) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setRemovingClientId((prev) => (prev === item.clientId ? null : prev));
      }
    }
  };

  const handleMutateUnsent = async (mutation: UnsentInputMutation) => {
    const targetThreadId = activeThread.id;
    if (
      !onMutateUnsentInput ||
      !activeThread.executorOnline ||
      inputProjectionRef.current?.queueInteractionLocks?.some((lock) =>
        lock.startsWith('unsent-retry:'),
      ) ||
      (mutation.action === 'retry' &&
        (aborting ||
          switchingModel ||
          switchingPermission ||
          inFlightModelSwitchThreadsRef.current.has(targetThreadId) ||
          inFlightPermissionSwitchThreadsRef.current.has(targetThreadId) ||
          queuedPermissionSwitchesRef.current.has(targetThreadId))) ||
      unsentActionsRef.current[targetThreadId]
    ) {
      return;
    }
    const action = { ...mutation };
    uncertainUnsentErrorRef.current = null;
    unsentActionsRef.current = { ...unsentActionsRef.current, [targetThreadId]: action };
    setUnsentActions(unsentActionsRef.current);
    setSendError(null);
    try {
      await onMutateUnsentInput(mutation);
    } catch (err) {
      const cancelledByStop =
        err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP';
      const latestProjection = inputProjectionRef.current;
      const settledElsewhere =
        isUncertainDeliveryError(err) &&
        activeThreadIdRef.current === targetThreadId &&
        latestProjection !== null &&
        !latestProjection.queueInteractionLocks?.includes(`unsent-retry:${mutation.generation}`) &&
        !latestProjection.unsentInputs?.some(
          (entry) =>
            entry.item.clientId === mutation.clientId && entry.generation === mutation.generation,
        );
      if (
        !cancelledByStop &&
        !settledElsewhere &&
        mountedRef.current &&
        activeThreadIdRef.current === targetThreadId
      ) {
        const message = err instanceof Error ? err.message : String(err);
        uncertainUnsentErrorRef.current = isUncertainDeliveryError(err)
          ? { threadId: targetThreadId, ...mutation, message }
          : null;
        setSendError(message);
      }
    } finally {
      if (unsentActionsRef.current[targetThreadId] === action) {
        const next = { ...unsentActionsRef.current };
        delete next[targetThreadId];
        unsentActionsRef.current = next;
        if (mountedRef.current) setUnsentActions(next);
      }
    }
  };

  useEffect(() => {
    const pending = unsentActionsRef.current[activeThread.id];
    if (!pending || !inputProjection) return;
    const stillRetained = inputProjection.unsentInputs?.some(
      (entry) => entry.item.clientId === pending.clientId && entry.generation === pending.generation,
    );
    if (
      stillRetained ||
      inputProjection.queueInteractionLocks?.includes(`unsent-retry:${pending.generation}`)
    ) {
      return;
    }
    const next = { ...unsentActionsRef.current };
    delete next[activeThread.id];
    unsentActionsRef.current = next;
    setUnsentActions(next);
  }, [activeThread.id, inputProjection]);

  const handleSteerQueuedItem = async (item: QueuedInputItem) => {
    if (
      item.synthetic ||
      item.nonSteerable ||
      !onSteerQueuedInput ||
      !activeThread.executorOnline ||
      steeringClientId !== null ||
      withdrawingEditClientId !== null ||
      removingClientId !== null
    ) {
      return;
    }
    if (inputProjection?.steerUnsupported) {
      setSendError(t('thread.steerUnsupportedNotice'));
      return;
    }
    const targetThreadId = activeThread.id;
    setOpenQueueMenu(null);
    setSteeringClientId(item.clientId);
    setSendError(null);
    try {
      const steered = await onSteerQueuedInput(item);
      if (!steered && activeThreadIdRef.current === targetThreadId) {
        setSendError(t('thread.steerUnsupportedNotice'));
      }
    } catch (err) {
      const cancelledByStop =
        err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP';
      if (!cancelledByStop) {
        setSendError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSteeringClientId((prev) => (prev === item.clientId ? null : prev));
    }
  };

  const handleRestoreStashedDraft = (target: StashedComposerDraft) => {
    if (
      taskMoveFence ||
      sending ||
      withdrawingEditClientId !== null ||
      attachments.hasUploading ||
      attachments.hasFailed
    ) {
      return;
    }
    setInteractionsCollapsed(true);
    const targetThreadId = activeThread.id;
    const currentText = draft;
    const currentReadyAttachments = attachments.items
      .filter((entry) => entry.status === 'ready' && entry.uploaded !== null)
      .map((entry) => ({ file: entry.file, uploaded: entry.uploaded! }));
    const hadUncertainPendingSend = pendingSendClientIdRef.current !== null;
    const withoutTarget = removeStashedDraft(
      stashedDraftsRef.current[targetThreadId] ?? EMPTY_STASHED_DRAFTS,
      target.id,
    );
    const nextStashedList = hasDraftContent(currentText, currentReadyAttachments)
      ? pushStashedDraft(withoutTarget, {
          id: randomUuid(),
          text: currentText,
          attachments: currentReadyAttachments,
          createdAt: Date.now(),
          ...(hadUncertainPendingSend ? { reuploadOnRestore: true } : {}),
        })
      : withoutTarget;
    setStashedDraftsByThread((prev) => {
      const next = { ...prev };
      if (nextStashedList.length > 0) next[targetThreadId] = nextStashedList;
      else delete next[targetThreadId];
      return next;
    });
    pendingSendClientIdRef.current = target.sendClientId ?? null;
    setDraft(target.text);
    const restoredAtts = target.attachments.map((a) => a.uploaded);
    lastSyncedAttachmentsKeyRef.current = restoredAtts.map((a) => a.path).join('\u0000');
    attachments.restoreReadyAttachments(target.attachments, activeThread.executorId, {
      reupload: Boolean(target.reuploadOnRestore),
    });
    if (accountScopeRef.current) {
      threadDraftSync.updateDraft(
        accountScopeRef.current,
        targetThreadId,
        {
          text: target.text,
          attachments: restoredAtts,
          stashedDrafts: serializeStashedDrafts(nextStashedList),
        },
        { immediatePersist: true },
      );
    }
    focusComposerEnd();
  };

  const handleDiscardStashedDraft = (id: string) => {
    const targetThreadId = activeThread.id;
    const allCurrent = stashedDraftsRef.current;
    const targetList = allCurrent[targetThreadId] ?? EMPTY_STASHED_DRAFTS;
    const discarded = targetList.find((entry) => entry.id === id);
    const remaining = removeStashedDraft(targetList, id);
    setStashedDraftsByThread((prev) => {
      const nextRemaining = removeStashedDraft(prev[targetThreadId] ?? EMPTY_STASHED_DRAFTS, id);
      const next = { ...prev };
      if (nextRemaining.length > 0) next[targetThreadId] = nextRemaining;
      else delete next[targetThreadId];
      return next;
    });
    if (accountScopeRef.current) {
      threadDraftSync.updateDraft(
        accountScopeRef.current,
        targetThreadId,
        { stashedDrafts: serializeStashedDrafts(remaining) },
        { immediatePersist: true },
      );
    }
    if (!discarded || discarded.attachments.length === 0) return;
    // Collect every attachment path still referenced by any remaining draft, active composer, or queued item.
    const retainedPaths = new Set<string>();
    for (const [tid, list] of Object.entries(allCurrent)) {
      const entries = tid === targetThreadId ? remaining : list;
      for (const entry of entries) {
        for (const att of entry.attachments) {
          if (att.uploaded.path) retainedPaths.add(att.uploaded.path);
        }
      }
    }
    for (const item of attachmentsItemsRef.current) {
      if (item.uploaded?.path) retainedPaths.add(item.uploaded.path);
    }
    for (const queued of [
      ...(inputProjection?.pendingQueue ?? []),
      ...(inputProjection?.unsentInputs ?? []).map((entry) => entry.item),
    ]) {
      for (const file of queued.files ?? []) {
        if (file.path) retainedPaths.add(file.path);
      }
    }
    for (const att of discarded.attachments) {
      if (att.uploaded.pathOrigin === 'desktop-host') continue;
      if (!att.uploaded.path || retainedPaths.has(att.uploaded.path)) continue;
      if (threadDraftSync.isAttachmentInFlight(att.uploaded.path)) continue;
      void api.discardUploadedAttachment({ path: att.uploaded.path }).catch(() => undefined);
    }
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!acceptsInput || composerLocked || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!acceptsInput || composerLocked || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const invalidatePendingSend = () => {
    if (pendingSendClientIdRef.current) {
      pendingSendClientIdRef.current = null;
      attachments.reuploadProtectedItems();
    }
  };
  const invalidatePendingSendRef = useRef(invalidatePendingSend);
  invalidatePendingSendRef.current = invalidatePendingSend;
  useEffect(() => {
    const failed = uncertainUnsentErrorRef.current;
    if (
      !failed ||
      failed.threadId !== activeThread.id ||
      !inputProjection ||
      inputProjection.queueInteractionLocks?.includes(`unsent-retry:${failed.generation}`)
    ) {
      return;
    }
    const stillRetained = inputProjection.unsentInputs?.some(
      (entry) => entry.item.clientId === failed.clientId && entry.generation === failed.generation,
    );
    if (stillRetained) return;
    uncertainUnsentErrorRef.current = null;
    setSendError((current) => (current === failed.message ? null : current));
  }, [activeThread.id, inputProjection]);
  const retainedSendClientIdRef = useRef<string | null>(null);
  useEffect(() => {
    const pending = pendingSendClientIdRef.current;
    if (!pending) {
      retainedSendClientIdRef.current = null;
      return;
    }
    if (unsentClientIdsKey.split('\u0000').includes(pending)) retainedSendClientIdRef.current = pending;
    if (!sendingRef.current && retainedSendClientIdRef.current === pending) {
      retainedSendClientIdRef.current = null;
      const latest = inputProjectionRef.current;
      const deliveredSince =
        latest?.pendingQueue.some((item) => item.clientId === pending) ||
        latest?.steeringQueueClientIds?.includes(pending) ||
        messagesRef.current.some((m) => m.clientId === pending);
      if (!deliveredSince) invalidatePendingSendRef.current();
    }
  }, [unsentClientIdsKey, sending]);

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    if (!acceptsInput || composerLocked) return;
    const dropped = e.dataTransfer.files;
    if (dropped && dropped.length > 0) {
      invalidatePendingSend();
      attachments.addFiles(dropped);
    }
  };

  const projectBadgeLabel =
    (activeThread.projectName && activeThread.projectName.trim()) ||
    (activeThread.workingDir
      ? activeThread.workingDir.split(/[\\/]/).filter(Boolean).pop() ?? activeThread.workingDir
      : null);

  const activeErrorPersistId =
    inputProjection?.error && inputProjection.errorPersistId ? inputProjection.errorPersistId : null;
  const visibleMessages = useMemo(() => {
    const shown = activeErrorPersistId
      ? messages.filter(
          (m) =>
            m.role !== 'error' ||
            (m.id !== activeErrorPersistId && m.clientId !== activeErrorPersistId),
        )
      : messages;
    if (!unsentClientIdsKey) return shown;
    const retained = new Set(unsentClientIdsKey.split('\u0000'));
    return shown.filter((m) => Boolean(m.id) || !m.clientId || !retained.has(m.clientId));
  }, [messages, activeErrorPersistId, unsentClientIdsKey]);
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
  const transcriptItems = useMemo(
    () =>
      buildTranscriptItems(visibleMessages, hasStreaming ? streaming : null, inTurn, {
        pendingInteractionIds,
      }),
    [visibleMessages, hasStreaming, streaming, inTurn, pendingInteractionIds],
  );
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
  const autoContinueWait = useAutoContinueWait(inputProjection);
  const inputErrorText = isCompanionModelRequiredError(inputProjection?.error)
    ? t('thread.companionModelRequired')
    : (inputProjection?.error ?? '');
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
  const historyClientIds = useMemo(
    () => new Set(visibleMessages.flatMap((m) => (m.clientId ? [m.clientId] : []))),
    [visibleMessages],
  );
  const unsentRows = useMemo(
    () => visibleUnsentInputs(inputProjection, historyClientIds).map(unsentTimelineRow),
    [inputProjection, historyClientIds],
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
  const pendingSendKey = `${accountScope ?? ''}\u0000${activeThread.id}`;
  const storedPendingSends = pendingSends[pendingSendKey];
  const visiblePendingSends = useMemo(
    () =>
      (storedPendingSends ?? []).filter(
        (entry) => !isPendingSendSettled(entry.clientId, inputProjection, historyClientIds),
      ),
    [storedPendingSends, inputProjection, historyClientIds],
  );
  useEffect(() => {
    if (!storedPendingSends || visiblePendingSends.length === storedPendingSends.length) return;
    const settled = new Set(
      storedPendingSends
        .filter((entry) => !visiblePendingSends.includes(entry))
        .map((entry) => entry.clientId),
    );
    updatePendingSends(pendingSendKey, (list) => {
      const next = list.filter((entry) => !settled.has(entry.clientId));
      return next.length === list.length ? list : next;
    });
  }, [pendingSendKey, storedPendingSends, visiblePendingSends, updatePendingSends]);
  useEffect(() => {
    const inFlight = inFlightSubmissionRef.current;
    if (
      inFlight &&
      sendingRef.current &&
      inFlight.scope === accountScope &&
      inFlight.threadId === activeThread.id &&
      historyClientIds.has(inFlight.clientId)
    ) {
      historyConfirmedSendsRef.current.add(`${pendingSendKey}\u0000${inFlight.clientId}`);
    }
  }, [accountScope, activeThread.id, historyClientIds, pendingSendKey]);
  const queuedPendingSends = inputProjection
    ? visiblePendingSends.filter((entry) => entry.mode === 'enqueue')
    : [];
  const tailPendingSends = visiblePendingSends.filter((entry) => !queuedPendingSends.includes(entry));
  const hasTranscriptContent = timelineRows.length > 0 || tailPendingSends.length > 0;
  hasTranscriptContentRef.current = hasTranscriptContent;
  const prevChatActiveEffectRef = useRef(isChatTabActive);
  const prevCoveredEffectRef = useRef(covered);
  useLayoutEffect(() => {
    const chatBecameActive = !prevChatActiveEffectRef.current && isChatTabActive;
    const uncovered = prevCoveredEffectRef.current && !covered;
    prevChatActiveEffectRef.current = isChatTabActive;
    prevCoveredEffectRef.current = covered;

    if (!isChatTabActive || covered || locatingHashTargetRef.current) return;
    const el = scrollRef.current;
    if (!el) return;

    if (
      (chatBecameActive || uncovered) &&
      !pendingThreadRestoreRef.current &&
      hasPositionedThreadRef.current === activeThread.id
    ) {
      const saved = getThreadScrollSnapshot(accountScope, activeThread.id);
      if (saved) {
        pendingThreadRestoreRef.current = {
          threadId: activeThread.id,
          accountScope,
          snapshot: saved,
          appliedOnce: false,
          olderPagesWalked: 0,
          walkingOlder: false,
          offlineExhausted: false,
        };
      }
    }

    const pending = pendingThreadRestoreRef.current;
    if (pending && pending.threadId === activeThread.id) {
      if (!hasTranscriptContent) {
        if (!loadingMessages && historyFresh) {
          pendingThreadRestoreRef.current = null;
          nearBottomRef.current = true;
          setShowScrollToBottom(false);
          hasPositionedThreadRef.current = activeThread.id;
        }
        return;
      }
      const { top, matchedAnchor } = resolveRestoredScrollTop(el, pending.snapshot);
      if (
        !matchedAnchor &&
        pending.snapshot.visibleAnchors.length > 0 &&
        hasMoreOlderRef.current &&
        onLoadOlderRef.current &&
        pending.olderPagesWalked < MAX_RESTORE_OLDER_PAGES
      ) {
        setScrollTopProgrammatically(el, top);
        pending.appliedOnce = true;
        if (pending.offlineExhausted) {
          hasPositionedThreadRef.current = activeThread.id;
          nearBottomRef.current = false;
          setShowScrollToBottom(el.scrollHeight - el.clientHeight > 120);
          return;
        }
        if (!pending.walkingOlder && !olderLoadInFlightRef.current && !loadingMessagesRef.current) {
          const restoreToken = pending;
          restoreToken.walkingOlder = true;
          restoreToken.olderPagesWalked += 1;
          activeOlderRestoreTokenRef.current = restoreToken;
          olderLoadInFlightRef.current = true;
          void onLoadOlderRef
            .current({
              beforeApply: () => {
                if (pendingThreadRestoreRef.current !== restoreToken) {
                  captureScrollAnchor(activeThreadIdRef.current, 'prepend');
                }
              },
            })
            .then((res) => {
              if (pendingThreadRestoreRef.current !== restoreToken) return;
              if (res.cacheExhaustedOffline) {
                restoreToken.olderPagesWalked = Math.max(0, restoreToken.olderPagesWalked - 1);
                if (!canLoadOlderRemoteRef.current) {
                  restoreToken.offlineExhausted = true;
                }
                setRestoreTick((n) => n + 1);
                return;
              }
              if (res.failed || !res.hasMoreOlder) {
                restoreToken.olderPagesWalked = MAX_RESTORE_OLDER_PAGES;
                setRestoreTick((n) => n + 1);
              }
            })
            .catch(() => {
              if (pendingThreadRestoreRef.current !== restoreToken) return;
              restoreToken.olderPagesWalked = MAX_RESTORE_OLDER_PAGES;
              setRestoreTick((n) => n + 1);
            })
            .finally(() => {
              if (activeOlderRestoreTokenRef.current === restoreToken) {
                activeOlderRestoreTokenRef.current = null;
                olderLoadInFlightRef.current = false;
              }
              if (pendingThreadRestoreRef.current === restoreToken) {
                restoreToken.walkingOlder = false;
                setRestoreTick((n) => n + 1);
              }
            });
        }
        return;
      }

      setScrollTopProgrammatically(el, top);
      pending.appliedOnce = true;
      hasPositionedThreadRef.current = activeThread.id;
      const atRestoredBottom =
        el.scrollHeight - el.scrollTop - el.clientHeight <= 2 &&
        pending.snapshot.wasNearBottom !== false;
      setShowScrollToBottom(!atRestoredBottom && el.scrollHeight - el.clientHeight > 120);
      if (historyFresh) {
        nearBottomRef.current = atRestoredBottom;
        pendingThreadRestoreRef.current = null;
        captureAndSaveScrollPosition(accountScope, activeThread.id, { withAnchors: true });
      } else {
        nearBottomRef.current = false;
      }
      return;
    }

    if (hasPositionedThreadRef.current === activeThread.id) return;
    setScrollTopProgrammatically(el, el.scrollHeight);
    nearBottomRef.current = true;
    setShowScrollToBottom(false);
    if (hasTranscriptContent && !loadingMessages) {
      hasPositionedThreadRef.current = activeThread.id;
      if (historyFresh) {
        captureAndSaveScrollPosition(accountScope, activeThread.id, { withAnchors: true });
      }
    }
  }, [
    accountScope,
    activeThread.id,
    canLoadOlderRemote,
    captureAndSaveScrollPosition,
    captureScrollAnchor,
    covered,
    hasMoreOlder,
    hasTranscriptContent,
    historyFresh,
    isChatTabActive,
    loadingMessages,
    messages,
    restoreTick,
    setScrollTopProgrammatically,
  ]);
  const newestTailPendingSendId = tailPendingSends[tailPendingSends.length - 1]?.clientId ?? null;
  useLayoutEffect(() => {
    if (newestTailPendingSendId && nearBottomRef.current) scrollToBottom('auto');
  }, [newestTailPendingSendId, scrollToBottom]);
  const hashOpenedFoldRef = useRef<string | null>(null);

  // Requests linked to this task. The computer links them from what the transcript shows and
  // announces nothing, so the cue to read again is a new request link, a step that manages one,
  // or the end of a turn.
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
      isChatTabActive &&
      !covered &&
      activeThread.executorOnline &&
      Boolean(activeThread.sessionId) &&
      !loadingMessages,
    signal: `${prSignal}|${turnsEnded}`,
  });
  // A diagram drawn in place of its source changes the reply's height with no new text. A viewer
  // following the reply stays at its end; one reading further up keeps the lines in view where
  // they are when the diagram is above them (the transcript has no scroll anchoring of its own).
  const handleReplyResized = useCallback(
    (block: HTMLElement, grewBy: number) => {
      const el = scrollRef.current;
      if (!el || !isChatTabActiveRef.current || coveredRef.current || locatingHashTargetRef.current) return;
      if (nearBottomRef.current) {
        setScrollTopProgrammatically(el, el.scrollHeight);
        return;
      }
      if (grewBy === 0) return;
      const wasAbove = block.getBoundingClientRect().bottom - grewBy <= el.getBoundingClientRect().top;
      if (wasAbove) setScrollTopProgrammatically(el, el.scrollTop + grewBy);
    },
    [setScrollTopProgrammatically],
  );
  // A request that turns up while the viewer follows the reply must not land below the fold.
  const prRowCount = prEntries.length;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || prRowCount === 0 || !isChatTabActiveRef.current || coveredRef.current || locatingHashTargetRef.current) return;
    if (nearBottomRef.current) setScrollTopProgrammatically(el, el.scrollHeight);
  }, [prRowCount, setScrollTopProgrammatically]);
  const trailingTurnRow = recoveryLabel ? 'retrying' : inTurn && !hasTrailingRunningActivity ? 'pulse' : null;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !isChatTabActive || covered || locatingHashTargetRef.current) return;
    if (anchoredMessagesRef.current === messagesRef.current) return;
    if (nearBottomRef.current) setScrollTopProgrammatically(el, el.scrollHeight);
  }, [trailingTurnRow, isChatTabActive, setScrollTopProgrammatically]);
  // Which work folds the viewer has opened. Fold keys are unique across threads.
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
  const messageOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  // Keep row action callbacks referentially stable across streaming updates so
  // historical TranscriptItemRow instances stay memoized.
  const activeThreadRef = useRef(activeThread);
  activeThreadRef.current = activeThread;
  const onForkMessageRef = useRef(onForkMessage);
  onForkMessageRef.current = onForkMessage;
  const onDeleteMessageRef = useRef(onDeleteMessage);
  onDeleteMessageRef.current = onDeleteMessage;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const handleForkAtMessage = useCallback((messageClientId: string, draftText?: string) => {
    onForkMessageRef.current?.(activeThreadRef.current, messageClientId, draftText);
  }, []);

  const handleDeleteAtMessage = useCallback((messageClientId: string) => {
    onDeleteMessageRef.current?.(activeThreadRef.current, messageClientId);
  }, []);

  const onOpenMessageSenderRef = useRef(onOpenMessageSender);
  onOpenMessageSenderRef.current = onOpenMessageSender;
  const handleOpenSender = useCallback((sender: MessageSender) => {
    onOpenMessageSenderRef.current?.(activeThreadRef.current, sender);
  }, []);

  const handleReplyToSelection = useCallback(
    (markdown: string) => composerRef.current?.insertQuote(markdown) ?? false,
    [],
  );

  const handleSelectionCopied = useCallback((kind: 'markdown' | 'styled', ok: boolean) => {
    onToastRef.current?.(
      tRef.current(
        !ok ? 'selection.copyFailed' : kind === 'styled' ? 'selection.copiedStyled' : 'selection.copiedMarkdown',
      ),
      ok ? 'info' : 'error',
    );
  }, []);

  const handleMessageLinkCopied = useCallback((ok: boolean) => {
    onToastRef.current?.(
      tRef.current(ok ? 'messageActionBar.linkCopied' : 'messageActionBar.copyLinkFailed'),
      ok ? 'info' : 'error',
    );
  }, []);

  // A step's or a reply's file opens here: images in the image viewer, everything else in a tab
  // of its own beside the conversation.
  const onOpenFeatureTabRef = useRef(onOpenFeatureTab);
  onOpenFeatureTabRef.current = onOpenFeatureTab;
  const handleOpenFile = useCallback((target: FilePreviewTarget) => {
    if (target.kind !== 'image') {
      if (onOpenFeatureTabRef.current) onOpenFeatureTabRef.current(fileTabForTarget(target, Date.now()));
      else setFilePreview(target);
      return;
    }
    const thread = activeThreadRef.current;
    setLightboxImage({
      url: target.fetchUrl,
      name: target.fileName,
      executorId: thread.executorId,
      executorOnline: thread.executorOnline,
      isLocalPreview: false,
    });
  }, []);

  const chatInFrontRef = useRef(false);
  chatInFrontRef.current = !covered && !panelCovered && !chatHidden && !lightboxImage && !filePreview;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const handleOpenSettingsLink = useMemo(
    () =>
      createSettingsLinkOpener({
        mounted: () => mountedRef.current,
        inFront: () => chatInFrontRef.current,
        thread: () => activeThreadRef.current,
        activeTabId: () => activeTabIdRef.current,
        navigate: (target) => api.navigateDeviceSettings(target),
        showRemoteDesktop: () => {
          const openTab = onOpenFeatureTabRef.current;
          openTab?.({ id: 'remote-desktop', kind: 'remote-desktop' });
          return Boolean(openTab);
        },
        notify: (outcome) =>
          onToastRef.current?.(
            tRef.current(outcome === 'unavailable' ? 'settingsLink.unavailable' : 'settingsLink.opened'),
            outcome === 'unavailable' ? 'error' : 'info',
          ),
      }),
    [],
  );

  // Compute per-row action bar visibility matching Desktop rules:
  // - User rows show the bar (with Fork disabled on the session's very first user message).
  // - Assistant rows show the bar only on turn-final completed replies (not mid-turn narration
  //   or streaming replies in an active turn), ignoring `steer` rows as turn boundaries,
  //   with the latest completed reply always gently visible.
  const transcriptActionMeta = useMemo(() => {
    const firstUserIndex = transcriptItems.findIndex(
      (item) => item.kind === 'user' && item.delivery !== 'steer',
    );
    const showBar = new Array<boolean>(transcriptItems.length).fill(false);
    const canForkRow = new Array<boolean>(transcriptItems.length).fill(false);
    let lastCompletedAssistantIndex = -1;

    for (let i = 0; i < transcriptItems.length; i += 1) {
      const item = transcriptItems[i]!;
      if (item.kind === 'user') {
        showBar[i] = true;
        const isFirstSessionUser = !hasMoreOlder && i === firstUserIndex;
        canForkRow[i] =
          threadCanFork &&
          Boolean(item.clientId) &&
          !isFirstSessionUser &&
          item.delivery !== 'steer';
        continue;
      }
      if (item.kind === 'assistant') {
        if (item.isLive || item.failedAttempt) continue;
        let nextUserIdx = -1;
        for (let j = i + 1; j < transcriptItems.length; j += 1) {
          const candidate = transcriptItems[j]!;
          if (candidate.kind === 'user' && candidate.delivery !== 'steer') {
            nextUserIdx = j;
            break;
          }
        }
        // Still inside an active trailing turn: wait until the turn finishes.
        if (nextUserIdx === -1 && inTurn) continue;
        const scanEnd = nextUserIdx === -1 ? transcriptItems.length : nextUserIdx;
        let hasLaterWorkInTurn = false;
        for (let j = i + 1; j < scanEnd; j += 1) {
          const k = transcriptItems[j]!.kind;
          if (k === 'assistant' || k === 'activity') {
            hasLaterWorkInTurn = true;
            break;
          }
        }
        if (!hasLaterWorkInTurn) {
          showBar[i] = true;
          canForkRow[i] = threadCanFork && Boolean(item.clientId);
          lastCompletedAssistantIndex = i;
        }
      }
    }

    // While the turn runs, its newest reply may still receive text even after the device has
    // persisted the row, so an unfinished component block there keeps waiting for its next line.
    let growingAssistantIndex = -1;
    if (inTurn) {
      for (let i = transcriptItems.length - 1; i >= 0; i -= 1) {
        const item = transcriptItems[i]!;
        if (item.kind === 'assistant') {
          if (!item.failedAttempt) growingAssistantIndex = i;
          break;
        }
        if (item.kind === 'user' && item.delivery !== 'steer') break;
      }
    }

    return { showBar, canForkRow, lastCompletedAssistantIndex, growingAssistantIndex };
  }, [transcriptItems, hasMoreOlder, inTurn, threadCanFork]);

  // Buttons inside an answer send literal text as the user. They bypass the composer: no slash
  // command resolution, and the draft, attachments and stashed drafts stay as they are.
  const answerSendRef = useRef<NonNullable<RichAnswerHost['send']>>(async () => false);
  answerSendRef.current = async (text, receiptKey) => {
    const threadId = activeThread.id;
    // Same gate as the composer: while a model or permission switch is settling, a send could
    // still be queued with the configuration the viewer just moved away from.
    if (
      inFlightModelSwitchThreadsRef.current.has(threadId) ||
      inFlightPermissionSwitchThreadsRef.current.has(threadId) ||
      queuedPermissionSwitchesRef.current.has(threadId)
    ) {
      return false;
    }
    // A retry of the same button reuses the id of its failed attempt; another button gets its own.
    const stillSignedIn = richAnswerStillSignedIn();
    const clientId = claimRichAnswerSendId(receiptKey, text, randomUuid);
    try {
      // The empty range list marks the text as holding no command, so the device treats a
      // leading "/" as ordinary text instead of a slash command.
      await onSend(text, isStreaming ? 'enqueue' : 'send', undefined, { clientId, slashCommandRanges: [] });
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === INPUT_RETAINED_UNSENT_ERROR_CODE) {
        releaseRichAnswerSendId(receiptKey);
      }
      return false;
    }
    // Signed out while the send was on its way: it went through, but nothing more is saved.
    if (!stillSignedIn()) return false;
    releaseRichAnswerSendId(receiptKey);
    if (mountedRef.current && activeThreadIdRef.current === threadId) {
      nearBottomRef.current = true;
      scrollToBottom('auto');
    }
    return true;
  };
  // Buttons that call a plugin tool run it on the device that owns the thread, under the
  // thread's own permissions; the result comes back to this button only.
  const answerCallRef = useRef<NonNullable<RichAnswerHost['callPlugin']>>(async () => ({ ok: false, message: '' }));
  answerCallRef.current = async (request, receiptKey) => {
    try {
      const outcome = await api.callAnswerPlugin(activeThread.id, request, receiptKey);
      // The request left but no answer came back: the tool may have run, so say that instead
      // of inviting a plain retry.
      if ('unconfirmed' in outcome) return { ok: false, message: t('richAnswer.callUnconfirmed') };
      return outcome;
    } catch (err) {
      // A device on an older Cindy does not know this channel yet.
      if (/CHANNEL_NOT_ALLOWED/.test(err instanceof Error ? err.message : String(err))) {
        return { ok: false, message: t('richAnswer.callNeedsDesktopUpdate') };
      }
      throw err;
    }
  };
  const answerCanSend =
    acceptsInput && !creationPending && !switchingModel && !switchingPermission;
  const answerHost = useMemo<RichAnswerHost>(
    () => ({
      stateScope: `${accountScope}:${activeThread.executorId}:${activeThread.id}`,
      send: answerCanSend ? (text, receiptKey) => answerSendRef.current(text, receiptKey) : null,
      // The call runs under the thread's permissions, so it waits out a switch like a send does.
      // The device refuses component calls for threads it runs on an SSH host: do not offer them.
      callPlugin:
        answerCanSend && !activeThread.remoteHostId
          ? (request, receiptKey) => answerCallRef.current(request, receiptKey)
          : null,
    }),
    [accountScope, activeThread.executorId, activeThread.id, activeThread.remoteHostId, answerCanSend],
  );

  // Track URL hash reactively so fragment-only navigation (`#msg=...`) and browser
  // Back/Forward re-target within the currently open thread.
  const [urlHashState, setUrlHashState] = useState<{ threadId: string; hash: string }>(() => ({
    threadId: activeThread.id,
    hash:
      typeof window !== 'undefined' &&
      doesUrlTargetThread(
        window.location.pathname,
        window.location.search,
        activeThread,
        embedded,
        urlAnchorContext,
      )
        ? window.location.hash
        : '',
  }));
  const urlHash = urlHashState.threadId === activeThread.id ? urlHashState.hash : '';
  const [hashJumpSeq, setHashJumpSeq] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncHash = (forceJump = false) => {
      const targeted = doesUrlTargetThread(
        window.location.pathname,
        window.location.search,
        activeThread,
        embedded,
        urlAnchorContext,
      );
      const next = targeted ? window.location.hash : '';
      const nextKey = `${activeThread.id}::${next}`;
      if (forceJump && next.startsWith('#msg=')) {
        lastAnchoredHashRef.current = null;
        fetchedAnchorHashRef.current = null;
      }
      if (next.startsWith('#msg=') && lastAnchoredHashRef.current !== nextKey) {
        pendingThreadRestoreRef.current = null;
        locatingHashTargetRef.current = true;
        nearBottomRef.current = false;
      } else {
        locatingHashTargetRef.current = false;
      }
      setUrlHashState({ threadId: activeThread.id, hash: next });
      if (forceJump && next.startsWith('#msg=')) {
        setHashJumpSeq((seq) => seq + 1);
      }
    };
    const onUrlChange = () => syncHash(false);
    const onExplicitJump = () => syncHash(true);
    syncHash(false);
    window.addEventListener('hashchange', onUrlChange);
    window.addEventListener('popstate', onUrlChange);
    window.addEventListener(NARA_HASH_ANCHOR_JUMP_EVENT, onExplicitJump);
    return () => {
      window.removeEventListener('hashchange', onUrlChange);
      window.removeEventListener('popstate', onUrlChange);
      window.removeEventListener(NARA_HASH_ANCHOR_JUMP_EVENT, onExplicitJump);
    };
  }, [
    activeThread.id,
    activeThread.executorId,
    activeThread.sessionId,
    activeThread.orcaLeadSessionId,
    activeThread.orcaRemoteLead?.leadDeviceId,
    activeThread.orcaRemoteLead?.leadSessionId,
    embedded,
    urlAnchorContext,
  ]);

  // If the URL carries a `#msg=<clientId>` anchor, locate the message in the DOM — or walk
  // contiguous older pages in batches when it lies outside the currently loaded tail.
  const lastAnchoredHashRef = useRef<string | null>(null);
  const fetchedAnchorHashRef = useRef<string | null>(null);
  const anchorFetchInFlightRef = useRef<string | null>(null);
  const anchorContinuationTimerRef = useRef<number | null>(null);
  const hashHighlightTimerRef = useRef<{ timer: number; node: HTMLElement } | null>(null);
  const activeAnchorKeyRef = useRef<string | null>(null);
  const [anchorBatchSeq, setAnchorBatchSeq] = useState(0);
  const onLoadMessageAroundClientIdRef = useRef(onLoadMessageAroundClientId);
  onLoadMessageAroundClientIdRef.current = onLoadMessageAroundClientId;

  useEffect(() => {
    return () => {
      if (anchorContinuationTimerRef.current !== null) {
        window.clearTimeout(anchorContinuationTimerRef.current);
        anchorContinuationTimerRef.current = null;
      }
      if (hashHighlightTimerRef.current) {
        window.clearTimeout(hashHighlightTimerRef.current.timer);
        hashHighlightTimerRef.current.node.classList.remove('is-hash-target');
        hashHighlightTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !isChatTabActive) return;
    if (!urlHash.startsWith('#msg=')) {
      activeAnchorKeyRef.current = null;
      locatingHashTargetRef.current = false;
      lastAnchoredHashRef.current = null;
      fetchedAnchorHashRef.current = null;
      if (anchorContinuationTimerRef.current !== null) {
        window.clearTimeout(anchorContinuationTimerRef.current);
        anchorContinuationTimerRef.current = null;
      }
      return;
    }
    if (covered) return;
    const anchorKey = `${activeThread.id}::${urlHash}`;
    activeAnchorKeyRef.current = anchorKey;
    if (lastAnchoredHashRef.current === anchorKey) {
      locatingHashTargetRef.current = false;
      return;
    }
    let targetClientId = '';
    try {
      targetClientId = decodeURIComponent(urlHash.slice('#msg='.length));
    } catch {
      locatingHashTargetRef.current = false;
      lastAnchoredHashRef.current = anchorKey;
      return;
    }
    if (!targetClientId) {
      locatingHashTargetRef.current = false;
      return;
    }
    pendingThreadRestoreRef.current = null;
    locatingHashTargetRef.current = true;
    nearBottomRef.current = false;
    if (loadingMessages) return;
    const container = scrollRef.current;
    if (!container) return;
    const nodes = container.querySelectorAll<HTMLElement>('[data-message-client-id]');
    for (const node of nodes) {
      if (node.dataset.messageClientId === targetClientId) {
        lastAnchoredHashRef.current = anchorKey;
        hasPositionedThreadRef.current = activeThread.id;
        locatingHashTargetRef.current = false;
        anchorFetchInFlightRef.current = null;
        nearBottomRef.current = false;
        if (anchorContinuationTimerRef.current !== null) {
          window.clearTimeout(anchorContinuationTimerRef.current);
          anchorContinuationTimerRef.current = null;
        }
        const reveal = () => {
          if (!node.isConnected || activeAnchorKeyRef.current !== anchorKey) return;
          if (hashHighlightTimerRef.current) {
            window.clearTimeout(hashHighlightTimerRef.current.timer);
            hashHighlightTimerRef.current.node.classList.remove('is-hash-target');
            hashHighlightTimerRef.current = null;
          }
          node.scrollIntoView({ behavior: 'smooth', block: 'center' });
          captureAndSaveScrollPosition(accountScopeRef.current, activeThread.id, {
            withAnchors: true,
          });
          node.classList.remove('is-hash-target');
          void node.offsetWidth;
          node.classList.add('is-hash-target');
          const timer = window.setTimeout(() => {
            node.classList.remove('is-hash-target');
            if (hashHighlightTimerRef.current?.timer === timer) {
              hashHighlightTimerRef.current = null;
            }
          }, 1800);
          hashHighlightTimerRef.current = { timer, node };
        };
        // A fold opened for this link is still unfolding; aim once the message has its place.
        if (hashOpenedFoldRef.current === anchorKey) {
          hashOpenedFoldRef.current = null;
          window.setTimeout(reveal, 340);
        } else {
          reveal();
        }
        return;
      }
    }
    // The message is loaded but folded away with its turn's work: open that fold, then locate again.
    const holdingFoldKey = [
      findRelayFoldKeyForClientId(displayRowsRef.current, targetClientId, expandedWorkKeys),
      findWorkFoldKeyForClientId(transcriptRowsRef.current, targetClientId),
    ].find((key) => key !== null && !expandedWorkKeys.has(key));
    if (holdingFoldKey) {
      hashOpenedFoldRef.current = anchorKey;
      setExpandedWorkKeys((prev) => new Set(prev).add(holdingFoldKey));
      return;
    }
    if (
      activeThread.executorOnline &&
      onLoadMessageAroundClientIdRef.current &&
      fetchedAnchorHashRef.current !== anchorKey &&
      anchorFetchInFlightRef.current === null
    ) {
      if (anchorContinuationTimerRef.current !== null) {
        window.clearTimeout(anchorContinuationTimerRef.current);
        anchorContinuationTimerRef.current = null;
      }
      fetchedAnchorHashRef.current = anchorKey;
      anchorFetchInFlightRef.current = anchorKey;
      void onLoadMessageAroundClientIdRef
        .current(activeThread.id, targetClientId)
        .then((status) => {
          if (anchorFetchInFlightRef.current !== anchorKey) return;
          anchorFetchInFlightRef.current = null;
          if (activeAnchorKeyRef.current !== anchorKey) {
            if (activeAnchorKeyRef.current) {
              setAnchorBatchSeq((n) => n + 1);
            }
            return;
          }
          if (status === 'more') {
            // Yield one turn so React paints newly loaded messages, then continue locating.
            fetchedAnchorHashRef.current = null;
            if (anchorContinuationTimerRef.current !== null) {
              window.clearTimeout(anchorContinuationTimerRef.current);
            }
            anchorContinuationTimerRef.current = window.setTimeout(() => {
              anchorContinuationTimerRef.current = null;
              if (activeAnchorKeyRef.current === anchorKey) {
                setAnchorBatchSeq((n) => n + 1);
              }
            }, 0);
          } else if (status === 'found') {
            setAnchorBatchSeq((n) => n + 1);
          } else {
            locatingHashTargetRef.current = false;
          }
        })
        .catch(() => {
          if (anchorFetchInFlightRef.current === anchorKey) {
            anchorFetchInFlightRef.current = null;
            if (activeAnchorKeyRef.current && activeAnchorKeyRef.current !== anchorKey) {
              setAnchorBatchSeq((n) => n + 1);
            } else {
              locatingHashTargetRef.current = false;
            }
          }
        });
    } else if (
      anchorFetchInFlightRef.current === null &&
      (fetchedAnchorHashRef.current === anchorKey || !activeThread.executorOnline)
    ) {
      locatingHashTargetRef.current = false;
    }
  }, [
    activeThread.id,
    activeThread.executorOnline,
    anchorBatchSeq,
    covered,
    hashJumpSeq,
    isChatTabActive,
    loadingMessages,
    transcriptItems.length,
    urlHash,
    expandedWorkKeys,
  ]);

  const routeDeviceName = useCallback(
    (deviceId: string) => knownDevices.find((device) => device.deviceId === deviceId)?.name || null,
    [knownDevices],
  );

  const renderTranscriptItem = (
    item: TranscriptItem,
    idx: number,
    inFold: boolean,
    headless = false,
    reveal?: WorkReveal,
  ) => {
    const clientId = item.kind === 'user' || item.kind === 'assistant' ? item.clientId : undefined;
    const copyLinkText =
      clientId && messageOrigin
        ? buildMessageShareUrl(activeThread, clientId, messageOrigin, buddyId)
        : undefined;
    return (
      <TranscriptItemRow
        key={item.key}
        item={item}
        executorId={activeThread.executorId}
        executorOnline={activeThread.executorOnline}
        workingDir={activeThread.workingDir}
        projectDir={activeThread.projectDir}
        sessionId={activeThread.sessionId}
        remoteHostId={activeThread.remoteHostId}
        visible={isChatTabActive}
        inFold={inFold}
        headless={headless}
        reveal={reveal}
        streaming={idx === transcriptActionMeta.growingAssistantIndex}
        showActionBar={transcriptActionMeta.showBar[idx]}
        alwaysShowActionBar={idx === transcriptActionMeta.lastCompletedAssistantIndex}
        canFork={transcriptActionMeta.canForkRow[idx] && Boolean(onForkMessage)}
        canDelete={threadCanDeleteMessage && Boolean(clientId) && Boolean(onDeleteMessage)}
        deleteBlocked={inTurn}
        forking={Boolean(clientId && forkingMessageClientId === clientId)}
        copyLinkText={copyLinkText}
        onFork={onForkMessage ? handleForkAtMessage : undefined}
        onDelete={onDeleteMessage ? handleDeleteAtMessage : undefined}
        onCopiedLink={handleMessageLinkCopied}
        onPreviewImage={setLightboxImage}
        onOpenFile={handleOpenFile}
        onOpenSettingsLink={handleOpenSettingsLink}
        onOpenAutomationById={onOpenAutomationById}
        onOpenSender={onOpenMessageSender ? handleOpenSender : undefined}
        senderHome={
          item.kind === 'user' && item.sender
            ? resolveMessageSenderHome?.(activeThread, item.sender)
            : undefined
        }
        startedTasks={!inFold && item.kind === 'assistant' ? startedTasksByKey.get(item.key) : undefined}
        onLoadWorkDetails={onLoadWorkDetails}
        workDetailsInvalidationRev={workDetailsInvalidationRev}
      />
    );
  };
  const renderTrailingStartedTasks = (key: string) => {
    const tasks = startedTasksByKey.get(key);
    return tasks ? <StartedTaskLinks tasks={tasks} executorId={activeThread.executorId} /> : null;
  };
  const renderUnsentRow = (row: UnsentTimelineRow) => {
    const { entry } = row;
    const clientId = entry.item.clientId;
    const pending = unsentActions[activeThread.id] ?? null;
    const busyAction =
      pending?.clientId === clientId && pending.generation === entry.generation ? pending.action : null;
    const hostSavingRetry = Boolean(
      inputProjection?.queueInteractionLocks?.some((lock) => lock.startsWith('unsent-retry:')),
    );
    const disabled = !activeThread.executorOnline || pending !== null || hostSavingRetry;
    const retryDisabled = disabled || aborting || switchingModel || switchingPermission;
    const mutate = (action: UnsentInputMutation['action']) =>
      void handleMutateUnsent({ action, clientId, generation: entry.generation });
    return (
      <div key={row.key} className="nara-unsent-row" data-unsent-client-id={clientId}>
        {renderTranscriptItem(row.item, Number.NaN, false)}
        <div className="nara-unsent-status">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{t('thread.unsentLabel')}</span>
          {onMutateUnsentInput && (
            <>
              <button
                type="button"
                className={`nara-unsent-btn ${busyAction === 'retry' ? 'is-busy' : ''}`}
                title={t('thread.inputRetry')}
                aria-label={t('thread.inputRetry')}
                aria-busy={busyAction === 'retry' || undefined}
                disabled={retryDisabled}
                onClick={() => mutate('retry')}
              >
                <RotateCcw size={12} />
              </button>
              <button
                type="button"
                className={`nara-unsent-btn ${busyAction === 'delete' ? 'is-busy' : ''}`}
                title={t('thread.unsentDelete')}
                aria-label={t('thread.unsentDelete')}
                aria-busy={busyAction === 'delete' || undefined}
                disabled={disabled}
                onClick={() => mutate('delete')}
              >
                <Trash2 size={12} />
              </button>
            </>
          )}
        </div>
      </div>
    );
  };
  const renderWorkChild = (child: WorkFoldChild, liveTail: boolean, reveal?: WorkReveal) =>
    renderTranscriptItem(child.item, child.index, true, liveTail, reveal);
  const renderWorkMedia = (media: readonly TranscriptToolMedia[], cacheScope: string) => (
    <ToolMediaStrip
      key={cacheScope}
      media={media}
      mediaContext={{
        executorId: activeThread.executorId,
        executorOnline: activeThread.executorOnline,
        workingDir: activeThread.workingDir,
        projectDir: activeThread.projectDir,
        sessionId: activeThread.sessionId,
        remoteHostId: activeThread.remoteHostId,
      }}
      visible={isChatTabActive}
      cacheScope={cacheScope}
      onPreviewImage={setLightboxImage}
    />
  );
  const renderTimelineRow = (row: TimelineRow) =>
    row.kind === 'unsent' ? (
      renderUnsentRow(row)
    ) : row.kind === 'work' ? (
      <Fragment key={row.key}>
        <TurnFold
          row={row}
          expanded={expandedWorkKeys.has(row.key)}
          onToggle={toggleWorkFold}
          visible={isChatTabActive}
          scope={workScope}
          renderChild={renderWorkChild}
          renderMedia={renderWorkMedia}
        />
        {renderTrailingStartedTasks(row.key)}
      </Fragment>
    ) : row.item.kind === 'assistant' ? (
      renderTranscriptItem(row.item, row.index, false)
    ) : (
      <Fragment key={row.item.key}>
        {renderTranscriptItem(row.item, row.index, false)}
        {renderTrailingStartedTasks(row.item.key)}
      </Fragment>
    );

  const activeFeatureLabel = activeFeatureTab ? featureTabLabel(activeFeatureTab, t) : null;
  const remoteDesktopAction = (compact: boolean) =>
    onOpenFeatureTab && isDesktopPlatform(executorDevice?.platform) ? (
      <button
        type="button"
        className={compact ? 'nara-icon-btn nara-mobile-icon-btn' : 'nara-icon-btn'}
        disabled={!activeThread.executorOnline}
        onClick={() => onOpenFeatureTab({ id: 'remote-desktop', kind: 'remote-desktop' })}
        title={t('thread.tab.remoteDesktop')}
        aria-label={t('thread.tab.remoteDesktop')}
      >
        <Monitor size={compact ? 16 : 14} />
      </button>
    ) : null;
  const remoteDesktopRecoveryActive = !covered && !panelCovered && !lightboxImage && !filePreview;
  const renderedFeaturePanel =
    activeFeatureTab && activeFeatureTab.kind !== 'file'
      ? (renderFeatureTab?.(activeFeatureTab, activeThread) ??
        (activeFeatureTab.kind === 'remote-desktop' ? (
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
            />
          </RemoteDesktopPanelBoundary>
        ) : null))
      : null;

  // A file tab stays as it was left (scroll, source or preview) once it has been shown; one that
  // was only restored with the thread reads nothing until it is. Only the last few shown are kept
  // that way: an older one is read again when it is next opened.
  if (shownFileTabsRef.current.threadId !== activeThread.id) {
    shownFileTabsRef.current = { threadId: activeThread.id, ids: new Set() };
  }
  if (activeFeatureTab?.kind === 'file') {
    const shown = shownFileTabsRef.current.ids;
    // A tab that has been closed no longer takes the place of one still open.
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
      onPreviewFile: handleOpenFile,
    }),
    [
      activeThread.executorId,
      activeThread.executorOnline,
      activeThread.workingDir,
      activeThread.projectDir,
      activeThread.sessionId,
      activeThread.remoteHostId,
      handleOpenFile,
    ],
  );

  const renderTablist = () => (
    <div
      ref={(el) => {
        tablistRef.current = el;
        tabStrip.ref.current = el;
      }}
      className={`nara-tabs ${tabStrip.edgeClassName}`.trim()}
      onScroll={tabStrip.onScroll}
      role="tablist"
      onFocus={() => {
        tablistHadFocusRef.current = true;
      }}
      onBlur={(e) => {
        const nextFocused = e.relatedTarget as Node | null;
        if (nextFocused && !tablistRef.current?.contains(nextFocused)) {
          tablistHadFocusRef.current = false;
        }
      }}
    >
      <div className={`nara-tab pinned ${isChatTabActive ? 'active' : ''}`}>
        <button
          ref={(el) => {
            if (el) tabButtonRefs.current.set(THREAD_CHAT_TAB_ID, el);
            else tabButtonRefs.current.delete(THREAD_CHAT_TAB_ID);
          }}
          type="button"
          role="tab"
          aria-selected={isChatTabActive}
          tabIndex={isChatTabActive ? 0 : -1}
          className="nara-tab-trigger"
          onClick={() => onSelectTab(THREAD_CHAT_TAB_ID)}
          onKeyDown={(e) => handleTabKeyDown(e, THREAD_CHAT_TAB_ID)}
          title={formatThreadDisplayTitle(activeThread.title, t)}
        >
          <span className={`nara-thread-glyph ${activeThread.running ? 'running' : ''}`}>
            {/* Keyed so a crystal never carries one thread's turn into the next. */}
            <ThreadCrystal key={activeThread.id} running={activeThread.running} size={14} />
          </span>
          <span className="nara-tab-title">{formatThreadDisplayTitle(activeThread.title, t)}</span>
          {activeThread.needsYou && <span className="nara-needs-dot" />}
        </button>
      </div>
      {featureTabs.map((tab) => {
        const isCurrent = activeFeatureTab?.id === tab.id;
        const label = featureTabLabel(tab, t);
        return (
          <div key={tab.id} className={`nara-tab ${isCurrent ? 'active' : ''}`}>
            <button
              ref={(el) => {
                if (el) tabButtonRefs.current.set(tab.id, el);
                else tabButtonRefs.current.delete(tab.id);
              }}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              tabIndex={isCurrent ? 0 : -1}
              className="nara-tab-trigger"
              onClick={() => onSelectTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, tab.id)}
              title={label}
            >
              {tab.kind === 'file' ? (
                <span className="nara-tab-file-glyph" aria-hidden="true">
                  <FileGlyph fileName={label} size={12} />
                </span>
              ) : (
                <FeatureTabIcon kind={tab.kind} size={12} />
              )}
              <span className="nara-tab-title">{label}</span>
            </button>
            <button
              type="button"
              className="nara-tab-close"
              title={
                isCurrent
                  ? t('thread.closeTabWithShortcut', { title: label, shortcut: shortcuts.closeTab })
                  : t('thread.closeTab', { title: label })
              }
              aria-label={t('thread.closeTab', { title: label })}
              onClick={() => onCloseTab(tab.id)}
            >
              <X size={11} />
            </button>
          </div>
        );
      })}
    </div>
  );

  // Auto-expand the interaction deck when a brand-new blocking interaction arrives
  // (or clear collapsed state once all blocking interactions settle).
  useEffect(() => {
    const currentBlockingIds = new Set<string>();
    let hasNewBlocking = false;
    for (const entry of pendingInteractions) {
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
  }, [pendingInteractions]);

  // Resolve the active pending interaction and whether the queue blocks the composer.
  // Default priority puts synchronous blocking approvals/questions ahead of async questions,
  // and composer hiding evaluates the entire queue while expanded so browsing a desktop-only
  // card never bypasses another still-blocking request; collapsing the deck always restores
  // the composer and Stop control cleanly.
  const resolvedInteractionIndex = (() => {
    if (pendingInteractions.length === 0) return -1;
    if (activeInteractionId) {
      const matched = pendingInteractions.findIndex(
        (entry) => (entry.request?.requestId ?? entry.requestId ?? null) === activeInteractionId,
      );
      if (matched >= 0) return matched;
    }
    const firstSyncBlocking = pendingInteractions.findIndex(
      (entry) =>
        isWebActionableInteraction(entry) && entry.request?.delivery !== 'async',
    );
    if (firstSyncBlocking >= 0) return firstSyncBlocking;
    const firstActionable = pendingInteractions.findIndex((entry) =>
      isWebActionableInteraction(entry),
    );
    return firstActionable >= 0 ? firstActionable : 0;
  })();
  const activeInteractionEntry =
    resolvedInteractionIndex >= 0 ? pendingInteractions[resolvedInteractionIndex]! : null;
  const activeInteractionReqId =
    activeInteractionEntry?.request?.requestId ?? activeInteractionEntry?.requestId ?? null;
  const hasAnyBlockingInteraction = pendingInteractions.some((entry) =>
    isWebActionableInteraction(entry),
  );
  const activeInteractionCollapsed = hasAnyBlockingInteraction && interactionsCollapsed;
  const hideComposerForInteraction = hasAnyBlockingInteraction && !interactionsCollapsed;
  const queuePause = resolveQueuePauseState(inputProjection);
  const hasComposerAuxStrip = Boolean(
    (pendingCreation?.status === 'error' && pendingCreation.error) ||
      inputProjection?.error ||
      (inputProjection &&
        (inputProjection.pendingQueue.length > 0 || queuePause.showPausedStrip)) ||
      queuedPendingSends.length > 0 ||
      stashedDrafts.length > 0 ||
      sendError ||
      attachments.notice,
  );
  const composerHasHiddenDraft =
    hideComposerForInteraction &&
    (composerLocked ||
      attachments.items.length > 0 ||
      draft.trim().length > 0 ||
      hasAnyStashedDrafts);

  const navigateInternal = useInternalLinkNavigator();
  const resolveOwnThreadRoute = useCallback((): NaraRoute => {
    const currentRoute =
      typeof window !== 'undefined'
        ? parseNaraUrl(window.location.pathname, window.location.search)
        : ({ kind: 'root' } as const);
    if (embedded) {
      const leadThreadId =
        urlAnchorContext?.leadThreadId ??
        (currentRoute.kind === 'threads' || currentRoute.kind === 'buddy'
          ? currentRoute.threadId
          : undefined);
      const workerId = urlAnchorContext?.workerRouteIds?.[0] ?? activeThread.sessionId;
      if (currentRoute.kind === 'buddy' && leadThreadId) {
        return { kind: 'buddy', buddyId: currentRoute.buddyId, threadId: leadThreadId, workerId };
      }
      if (leadThreadId) {
        return {
          kind: 'threads',
          statusMode: currentRoute.kind === 'threads' ? currentRoute.statusMode : 'active',
          threadId: leadThreadId,
          workerId,
        };
      }
      return {
        kind: 'threads',
        statusMode: activeThread.status === 'archived' ? 'archived' : 'active',
        threadId: activeThread.id,
      };
    }
    if (currentRoute.kind === 'buddy') {
      return {
        kind: 'buddy',
        buddyId: currentRoute.buddyId,
        threadId: currentRoute.threadId ?? activeThread.id,
      };
    }
    return {
      kind: 'threads',
      statusMode: activeThread.status === 'archived' ? 'archived' : 'active',
      threadId: activeThread.id,
    };
  }, [activeThread.id, activeThread.sessionId, activeThread.status, embedded, urlAnchorContext]);

  const resolveThreadHashHref = useCallback(
    (hash: string): string | null => {
      const trimmedHash = hash.trim();
      if (!trimmedHash.startsWith('#msg=')) return null;
      const search = typeof window !== 'undefined' ? window.location.search : '';
      return `${formatNaraUrl(resolveOwnThreadRoute(), search)}${trimmedHash}`;
    },
    [resolveOwnThreadRoute],
  );

  const handleThreadHashNavigate = useCallback(
    (hash: string) => {
      if (typeof window === 'undefined') return;
      const trimmedHash = hash.trim();
      if (!trimmedHash.startsWith('#msg=')) return;
      const currentRoute = parseNaraUrl(window.location.pathname, window.location.search);
      const urlHasThreadId =
        (currentRoute.kind === 'threads' || currentRoute.kind === 'buddy') &&
        Boolean(currentRoute.threadId);
      const targetsThisThread = doesUrlTargetThread(
        window.location.pathname,
        window.location.search,
        activeThread,
        embedded,
        urlAnchorContext,
      );
      if (targetsThisThread && (urlHasThreadId || !navigateInternal)) {
        if (window.location.hash === trimmedHash) {
          window.dispatchEvent(new Event(NARA_HASH_ANCHOR_JUMP_EVENT));
        } else {
          window.location.hash = trimmedHash;
        }
        return;
      }
      if (!navigateInternal) return;
      const targetRoute = resolveOwnThreadRoute();
      const targetHref = `${formatNaraUrl(targetRoute, window.location.search)}${trimmedHash}`;
      navigateInternal({ route: targetRoute, hash: trimmedHash, href: targetHref });
    },
    [activeThread, embedded, navigateInternal, resolveOwnThreadRoute, urlAnchorContext],
  );

  return (
    <NaraHashLinkProvider
      onNavigateHash={handleThreadHashNavigate}
      resolveHashHref={resolveThreadHashHref}
    >
      {isMobile ? (
        <>
          {/* Amp-style Mobile Thread Header */}
          <header className="nara-mobile-topbar">
            <div className="nara-mobile-topbar-left">
              {leadingControl}
              <span
                className={`nara-mobile-topbar-glyph nara-thread-glyph ${activeThread.running ? 'running' : ''}`}
              >
                <ThreadCrystal key={activeThread.id} running={activeThread.running} />
              </span>
              <h1 className="nara-mobile-topbar-title" title={formatThreadDisplayTitle(activeThread.title, t)}>
                {formatThreadDisplayTitle(activeThread.title, t)}
              </h1>
            </div>

            <div className="nara-mobile-topbar-right">
              <BackgroundCommandsIndicator
                threadId={activeThread.id}
                executorOnline={activeThread.executorOnline}
                messages={messages}
                canStop={!taskMoveFence}
                visible={isChatTabActive && !covered && !chatHidden && !lightboxImage && !filePreview}
                agentKind={activeThread.agentKind}
                remoteExecution={Boolean(activeThread.remoteHostId || activeThread.agentDeviceId)}
                outputReadable={!activeThread.remoteHostId}
                compact={true}
              />
              {remoteDesktopAction(true)}
              {headerExtraAction}
              {threadSchedules &&
                threadSchedules.length > 0 &&
                onToggleSchedulePause &&
                onRunScheduleNow &&
                onDeleteSchedule &&
                onOpenAutomation && (
                  <ThreadSchedulePopover
                    schedules={threadSchedules}
                    compact={true}
                    onTogglePause={onToggleSchedulePause}
                    onRunNow={onRunScheduleNow}
                    onDelete={onDeleteSchedule}
                    onOpenAutomation={onOpenAutomation}
                    onScheduleHydrated={onScheduleHydrated}
                  />
                )}
              <DeviceStatusPopover
                compact={true}
                name={activeThread.executorName}
                online={activeThread.executorOnline}
                checking={executorPresence === 'checking'}
                device={executorDevice ?? null}
                hasSyncError={executorHasSyncError}
                covered={covered}
                onOpenStatus={onOpenDeviceStatus}
              />
              <button
                type="button"
                className="nara-icon-btn nara-mobile-icon-btn"
                disabled={archiveDisabled}
                onClick={() => void onArchiveToggle()}
                title={activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive')}
                aria-label={activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive')}
              >
                {activeThread.status === 'archived' ? <ArchiveRestore size={16} /> : <Archive size={16} />}
              </button>
              {onNewThread && (
                <button
                  type="button"
                  className="nara-icon-btn nara-mobile-icon-btn"
                  onClick={onNewThread}
                  title={
                    shortcuts.newThread
                      ? t('threads.newThread', { shortcut: shortcuts.newThread })
                      : t('newThread.title')
                  }
                  aria-label={t('newThread.title')}
                >
                  <SquarePen size={16} />
                </button>
              )}
            </div>
          </header>
          {featureTabs.length > 0 && (
            <div className="nara-mobile-subtabbar">{renderTablist()}</div>
          )}
        </>
      ) : (
        /* Thread-scoped Desktop Top Tab Bar: in-flow sidebar toggle + current thread primary tab + feature tabs */
        <header className="nara-tabbar">
          <div className="nara-tabbar-left">
            {leadingControl && (
              <div className="nara-tabbar-leading">
                {leadingControl}
                <span className="nara-tabbar-sep" aria-hidden="true" />
              </div>
            )}
            {renderTablist()}
          </div>

          {/* Quiet right-side context metadata */}
          <div className="nara-tabbar-meta">
            <BackgroundCommandsIndicator
              threadId={activeThread.id}
              executorOnline={activeThread.executorOnline}
              messages={messages}
              canStop={!taskMoveFence}
              visible={isChatTabActive && !covered && !chatHidden && !lightboxImage && !filePreview}
              agentKind={activeThread.agentKind}
              remoteExecution={Boolean(activeThread.remoteHostId || activeThread.agentDeviceId)}
              outputReadable={!activeThread.remoteHostId}
            />
            {threadSchedules &&
              threadSchedules.length > 0 &&
              onToggleSchedulePause &&
              onRunScheduleNow &&
              onDeleteSchedule &&
              onOpenAutomation && (
                <ThreadSchedulePopover
                  schedules={threadSchedules}
                  onTogglePause={onToggleSchedulePause}
                  onRunNow={onRunScheduleNow}
                  onDelete={onDeleteSchedule}
                  onOpenAutomation={onOpenAutomation}
                  onScheduleHydrated={onScheduleHydrated}
                />
              )}
            {projectBadgeLabel && (
              <span
                className="nara-meta-chip nara-meta-project"
                title={activeThread.workingDir ?? activeThread.projectDir ?? undefined}
              >
                <FolderClosed size={12} style={{ flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {projectBadgeLabel}
                </span>
              </span>
            )}
            <DeviceStatusPopover
              name={activeThread.executorName}
              online={activeThread.executorOnline}
              checking={executorPresence === 'checking'}
              device={executorDevice ?? null}
              hasSyncError={executorHasSyncError}
              covered={covered}
              onOpenStatus={onOpenDeviceStatus}
            />
            {remoteDesktopAction(false)}
            {headerExtraAction}
            <button
              type="button"
              className="nara-icon-btn"
              disabled={archiveDisabled}
              onClick={() => void onArchiveToggle()}
              title={activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive')}
              aria-label={activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive')}
            >
              {activeThread.status === 'archived' ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            </button>
          </div>
        </header>
      )}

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
              // In front and not behind another pane: a file out of sight reads and runs nothing.
              active={isCurrent && !covered}
              agentRunning={inTurn}
            />
          </div>
        );
      })}

      {activeFeatureTab && activeFeatureTab.kind !== 'file' && (
        <div className="nara-feature-tab-panel" role="tabpanel" aria-label={activeFeatureLabel ?? undefined}>
          {renderedFeaturePanel ?? (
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
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Centered Reading Column */}
        <div className="nara-thread-body-wrap">
          {loadingOlder && transcriptItems.length > 0 && (
            <div className="nara-history-loader" role="status" aria-label={t('thread.loadingOlder')}>
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={13} />
              </span>
            </div>
          )}
          <div
            ref={scrollRef}
            className="nara-thread-scroll"
            onScroll={handleTranscriptScroll}
            onWheel={handleTranscriptWheel}
            onTouchStart={handleTranscriptTouchStart}
            onTouchMove={handleTranscriptTouchMove}
            onTouchEnd={handleTranscriptTouchEnd}
            onTouchCancel={handleTranscriptTouchEnd}
          >
            <RichAnswerHostProvider value={answerHost}>
            <MarkdownResizedContext.Provider value={handleReplyResized}>
            <RouteDeviceNameContext.Provider value={routeDeviceName}>
            <div className="nara-thread-column">
              {hasMoreOlder && !loadingOlder && !loadingMessages && transcriptItems.length > 0 && autoBackfillPaused && (
                <div className="nara-load-older-wrap">
                  <button
                    type="button"
                    className="nara-load-older-btn"
                    onClick={triggerManualLoadOlder}
                  >
                    {t('thread.loadOlder')}
                  </button>
                </div>
              )}
              {loadingMessages && timelineRows.length === 0 && tailPendingSends.length === 0 ? (
                <div className="nara-empty-muted" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                  <span className="nara-spin" aria-hidden="true">
                    <Loader2 size={14} />
                  </span>
                  <span>{t('thread.loadingMessages')}</span>
                </div>
              ) : timelineRows.length === 0 && tailPendingSends.length === 0 && !inTurn ? (
                <div className="nara-empty-muted">{t('thread.emptyMessages')}</div>
              ) : (
                displayRows.map((row) =>
                  row.kind === 'relay' ? (
                    <RelayFold
                      key={relayElementKey(row)}
                      row={row}
                      expanded={isRelayFoldOpen(row, expandedWorkKeys)}
                      onToggle={toggleRelayFold}
                      renderRow={renderTimelineRow}
                    />
                  ) : (
                    renderTimelineRow(row)
                  ),
                )
              )}
              {tailPendingSends.map((entry) => (
                <div
                  key={entry.userItem.key}
                  className={`nara-pending-send-row ${entry.acked ? 'is-acked' : ''}`}
                  data-pending-client-id={entry.clientId}
                  aria-busy={!entry.acked || undefined}
                >
                  {renderTranscriptItem(entry.userItem, Number.NaN, false)}
                </div>
              ))}

              {trailingTurnRow === 'retrying' ? (
                <div className="nara-turn-pulse is-retrying" role="status" title={recoveryLabel ?? undefined}>
                  <RefreshCw size={11} className="nara-turn-pulse-icon" aria-hidden="true" />
                  <span className="nara-turn-pulse-label">{recoveryLabel}</span>
                </div>
              ) : (
                trailingTurnRow === 'pulse' && (
                  <div className="nara-turn-pulse" aria-label={t('thread.runningLabel')}>
                    <span className="nara-turn-pulse-dot" />
                  </div>
                )
              )}

              {/* Not tied to the transcript: a task keeps the requests linked by hand after its
                  messages are cleared. */}
              <PrStatusPanel threadId={activeThread.id} entries={prEntries} />
            </div>
            </RouteDeviceNameContext.Provider>
            </MarkdownResizedContext.Provider>
            </RichAnswerHostProvider>
          </div>

          {showScrollToBottom && (
            <button
              type="button"
              className="nara-scroll-bottom-btn"
              onClick={() => scrollToBottom('smooth')}
              title={t('thread.scrollToBottom')}
              aria-label={t('thread.scrollToBottom')}
            >
              <ArrowDown size={15} />
            </button>
          )}
        </div>

        {/* Pending Interactions (Needs You) */}
        {activeInteractionEntry && (
          <div
            className={`nara-interactions-wrap ${
              activeInteractionCollapsed
                ? 'is-collapsed'
                : hideComposerForInteraction
                  ? hasComposerAuxStrip
                    ? 'is-composer-hidden'
                    : 'is-composer-hidden is-replacing-composer'
                  : ''
            }`}
            data-composer-busy={composerHasHiddenDraft ? 'true' : undefined}
          >
            {activeInteractionCollapsed ? (
              <CollapsedInteractionBar
                entry={activeInteractionEntry}
                threadId={activeThread.id}
                pendingEntries={pendingInteractions}
                pendingCount={pendingInteractions.length}
                onExpand={() => setInteractionsCollapsed(false)}
              />
            ) : (
              <InteractionCard
                key={activeInteractionReqId ?? `inter-${resolvedInteractionIndex}`}
                entry={activeInteractionEntry}
                threadId={activeThread.id}
                mediaContext={{
                  ...fileTabContext,
                  cacheScope: activeInteractionReqId ?? undefined,
                  onOpenSettingsLink: handleOpenSettingsLink,
                  visible: isChatTabActive && !covered && !chatHidden && !lightboxImage && !filePreview,
                }}
                queueMeta={
                  pendingInteractions.length > 1
                    ? {
                        index: resolvedInteractionIndex,
                        total: pendingInteractions.length,
                        onSelect: (nextIdx) => {
                          const target = pendingInteractions[nextIdx];
                          const targetId =
                            target?.request?.requestId ?? target?.requestId ?? null;
                          setActiveInteractionId(targetId);
                        },
                      }
                    : undefined
                }
                onCollapse={
                  hasAnyBlockingInteraction ? () => setInteractionsCollapsed(true) : undefined
                }
                onResolve={onResolveInteraction}
              />
            )}
          </div>
        )}

        {/* Floating Rounded Composer (kept mounted when hidden so editor undo history survives) */}
        <div
          className={`nara-composer-outer ${
            hideComposerForInteraction
              ? hasComposerAuxStrip
                ? 'is-aux-only'
                : 'is-hidden-by-interaction'
              : ''
          }`}
          hidden={hideComposerForInteraction && !hasComposerAuxStrip}
          aria-hidden={hideComposerForInteraction && !hasComposerAuxStrip ? true : undefined}
          onPointerMove={handleComposerPointerMove}
        >
          <PlanDock
            key={activeThread.id}
            plan={threadPlan}
            running={inTurn}
            hidden={hideComposerForInteraction}
          />
          {pendingCreation?.status === 'error' && pendingCreation.error && (
            <div className="nara-msg-error nara-input-error-bar" role="alert">
              <span className="nara-input-error-text">
                <AlertCircle size={14} className="nara-input-error-icon" />
                <span>{pendingCreation.error}</span>
              </span>
              <span className="nara-input-error-actions">
                {onEditPendingCreation && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputEdit')}
                    aria-label={t('thread.inputEdit')}
                    onClick={onEditPendingCreation}
                  >
                    <Pencil size={13} />
                  </button>
                )}
                {onRetryPendingCreation && activeThread.executorOnline && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputRetry')}
                    aria-label={t('thread.inputRetry')}
                    onClick={onRetryPendingCreation}
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
                {onDismissPendingCreation && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputDismiss')}
                    aria-label={t('thread.inputDismiss')}
                    onClick={onDismissPendingCreation}
                  >
                    <X size={13} />
                  </button>
                )}
              </span>
            </div>
          )}
          {inputProjection?.error && (
            <div
              className={
                autoContinueWait
                  ? 'nara-msg-error nara-input-error-bar is-auto-continue'
                  : 'nara-msg-error nara-input-error-bar'
              }
              role={autoContinueWait ? 'status' : 'alert'}
              data-auto-continue={autoContinueWait?.kind}
            >
              {autoContinueWait ? (
                <AutoContinueWaitText wait={autoContinueWait} error={inputErrorText} />
              ) : (
                <span className="nara-input-error-text">
                  <AlertCircle size={14} className="nara-input-error-icon" />
                  <span>{inputErrorText}</span>
                </span>
              )}
              <span className="nara-input-error-actions">
                {!autoContinueWait &&
                  isCompanionModelRequiredError(inputProjection.error) &&
                  renderCompanionModelChooser()}
                {autoContinueWait && onCancelAutoContinue && activeThread.executorOnline && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.autoContinue.cancel')}
                    aria-label={t('thread.autoContinue.cancel')}
                    onClick={() =>
                      void onCancelAutoContinue().catch((err) =>
                        setSendError(err instanceof Error ? err.message : String(err)),
                      )
                    }
                  >
                    <TimerOff size={13} />
                  </button>
                )}
                {Boolean(inputProjection.errorRetryText) && onRetryInputError && acceptsInput && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputRetry')}
                    aria-label={t('thread.inputRetry')}
                    onClick={() =>
                      void onRetryInputError(inputProjection.recoveryClientId ?? null).catch((err) =>
                        setSendError(err instanceof Error ? err.message : String(err)),
                      )
                    }
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
                {onClearInputError && activeThread.executorOnline && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputDismiss')}
                    aria-label={t('thread.inputDismiss')}
                    onClick={() =>
                      void onClearInputError().catch((err) =>
                        setSendError(err instanceof Error ? err.message : String(err)),
                      )
                    }
                  >
                    <X size={13} />
                  </button>
                )}
              </span>
            </div>
          )}
          {stashedDrafts.length > 0 && (
            <div className="nara-stashed-drafts" role="list">
              {[...stashedDrafts].reverse().map((stashed) => {
                const previewText =
                  stashed.text.trim() ||
                  (stashed.attachments.length > 0
                    ? tp(stashed.attachments.length, 'thread.queueAttachmentCountOne', 'thread.queueAttachmentCount')
                    : '');
                return (
                  <div key={stashed.id} className="nara-stashed-draft-row" role="listitem">
                    <button
                      type="button"
                      className="nara-stashed-draft-main"
                      disabled={
                        composerLocked ||
                        Boolean(taskMoveFence) ||
                        attachments.hasUploading ||
                        attachments.hasFailed
                      }
                      onClick={() => handleRestoreStashedDraft(stashed)}
                      title={t('thread.draftRestore')}
                    >
                      <span className="nara-stashed-draft-badge">
                        <FileText size={11} />
                        <span>{t('thread.draftLabel')}</span>
                      </span>
                      <span className="nara-stashed-draft-text">{previewText}</span>
                      {Boolean(stashed.text.trim()) && stashed.attachments.length > 0 && (
                        <span className="nara-input-queue-item-files">
                          <Paperclip size={10} />
                          <span>{stashed.attachments.length}</span>
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="nara-input-icon-btn"
                      title={t('thread.draftDiscard')}
                      aria-label={t('thread.draftDiscard')}
                      onClick={() => handleDiscardStashedDraft(stashed.id)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {(sendError || attachments.notice) && (
            <div
              className={`nara-msg-error ${isCompanionModelRequiredError(sendError) ? 'nara-input-error-bar' : ''}`}
              style={{ marginBottom: hideComposerForInteraction ? 0 : 8 }}
            >
              {isCompanionModelRequiredError(sendError) ? (
                <>
                  <span className="nara-input-error-text">{t('thread.companionModelRequired')}</span>
                  <span className="nara-input-error-actions">{renderCompanionModelChooser()}</span>
                </>
              ) : (
                sendError || attachments.notice
              )}
            </div>
          )}
          {taskMoveFence && (
            <div
              className={`nara-task-move-notice ${taskMoveFence.state === 'moving' ? 'is-moving' : ''}`}
              role="status"
            >
              <MonitorUp size={14} strokeWidth={1.9} className="nara-task-move-notice-icon" aria-hidden="true" />
              <span className="nara-task-move-notice-text">
                {t(taskMoveFence.state === 'moved' ? 'thread.taskMoved' : 'thread.taskMoving', {
                  device: taskMoveDeviceName,
                })}
              </span>
              {taskMoveFence.destinationThreadKey && (
                <NaraLink
                  className="nara-input-icon-btn nara-task-move-notice-link"
                  href={formatNaraUrl(
                    { kind: 'threads', statusMode: 'active', threadId: taskMoveFence.destinationThreadKey },
                    window.location.search,
                  )}
                  title={t('thread.taskMoveOpen', { device: taskMoveDeviceName })}
                  aria-label={t('thread.taskMoveOpen', { device: taskMoveDeviceName })}
                >
                  <ArrowUpRight size={13} />
                </NaraLink>
              )}
            </div>
          )}
          {inputProjection && (() => {
            const visibleQueue = inputProjection.pendingQueue;
            const queueCount = visibleQueue.length + queuedPendingSends.length;
            if (queueCount === 0 && !queuePause.showPausedStrip) return null;
            const heldIndex = visibleQueue.findIndex((entry) => entry.held);
            const moveLimit = heldIndex >= 0 ? heldIndex : visibleQueue.length;
            return (
              <div
                className={`nara-input-queue-strip ${queuePause.showPausedStrip ? 'is-paused' : ''}`}
                data-waiting={isStreaming && !queuePause.paused ? '' : undefined}
              >
                <div className="nara-input-queue-header">
                  <span className="nara-input-queue-label">
                    {queuePause.showPausedStrip
                      ? t('thread.queuePaused')
                      : t('thread.queueCount', { count: queueCount })}
                  </span>
                  {queuePause.showPausedStrip && onResumeQueue && acceptsInput && (
                    <button
                      type="button"
                      className="nara-input-icon-btn"
                      title={t('thread.queueResume')}
                      aria-label={t('thread.queueResume')}
                      disabled={queuePause.rowsLocked}
                      onClick={() =>
                        void onResumeQueue().catch((err) =>
                          setSendError(err instanceof Error ? err.message : String(err)),
                        )
                      }
                    >
                      <Play size={12} fill="currentColor" />
                    </button>
                  )}
                </div>
                {queueCount > 0 && (
                  <div className="nara-input-queue-items" role="list">
                    {visibleQueue.map((item, index) => {
                      const isSteeringThis =
                        steeringClientId === item.clientId ||
                        Boolean(inputProjection.steeringQueueClientIds?.includes(item.clientId));
                      const isWithdrawingThis = withdrawingEditClientId === item.clientId;
                      const isRemovingThis = removingClientId === item.clientId;
                      const isEditLockedElsewhere = Boolean(
                        inputProjection.queueEditLocks?.includes(item.clientId),
                      );
                      const isBusyThis =
                        isSteeringThis || isWithdrawingThis || isRemovingThis || isEditLockedElsewhere;
                      const canEditItem =
                        !item.synthetic && !item.nonEditable && Boolean(onWithdrawQueuedInput);
                      const canSteerItem =
                        !item.synthetic && !item.nonSteerable && Boolean(onSteerQueuedInput);
                      const canInlineRemoveEditable =
                        !item.synthetic && !item.nonEditable && Boolean(onRemoveQueuedInput);
                      const canMoveItem =
                        queueMove.available && !item.synthetic && index < moveLimit && moveLimit > 1;
                      const moveBlocked =
                        queuePause.rowsLocked ||
                        isBusyThis ||
                        queueMove.pending !== null ||
                        withdrawingEditClientId !== null ||
                        removingClientId !== null ||
                        steeringClientId !== null;
                      const canAct =
                        acceptsInput &&
                        (canEditItem || canSteerItem || canInlineRemoveEditable || canMoveItem);
                      const steerDisabled =
                        !canSteerItem ||
                        Boolean(inputProjection.steerUnsupported) ||
                        queuePause.executionPaused ||
                        queuePause.rowsLocked ||
                        isBusyThis ||
                        steeringClientId !== null ||
                        withdrawingEditClientId !== null ||
                        removingClientId !== null;
                      const editDisabled =
                        !canEditItem ||
                        queuePause.rowsLocked ||
                        isBusyThis ||
                        sending ||
                        withdrawingEditClientId !== null ||
                        removingClientId !== null ||
                        steeringClientId !== null ||
                        attachments.hasUploading ||
                        attachments.hasFailed;
                      const removeDisabled =
                        queuePause.rowsLocked ||
                        isBusyThis ||
                        withdrawingEditClientId !== null ||
                        removingClientId !== null ||
                        steeringClientId !== null;
                      const isMenuOpen = openQueueMenu?.clientId === item.clientId;
                      const displayText = item.synthetic
                        ? t('thread.queueAutoContinue')
                        : (item.slashCommandRanges?.length
                            ? projectSlashCommandsInText(item.text, item.slashCommandRanges)
                            : item.text) ||
                          (item.filesCount
                            ? tp(item.filesCount, 'thread.queueAttachmentCountOne', 'thread.queueAttachmentCount')
                            : '');

                      return (
                        <div
                          key={item.clientId}
                          role="listitem"
                          className={`nara-input-queue-item ${isBusyThis ? 'is-busy' : ''} ${isMenuOpen ? 'is-menu-open' : ''}`}
                        >
                          <div className="nara-input-queue-item-body">
                            <span
                              className="nara-input-queue-item-text"
                              onPointerEnter={(e) => syncTruncatedTitle(e.currentTarget, displayText)}
                            >
                              {displayText}
                            </span>
                            {!item.synthetic && Boolean(item.text) && Boolean(item.filesCount) && (
                              <span className="nara-input-queue-item-files">
                                <Paperclip size={10} />
                                <span>{item.filesCount}</span>
                              </span>
                            )}
                          </div>
                          {(item.synthetic || item.nonEditable) &&
                            onRemoveQueuedInput &&
                            activeThread.executorOnline && (
                              <button
                                type="button"
                                className="nara-input-icon-btn"
                                title={
                                  item.synthetic
                                    ? t('thread.queueCancelAutoContinue')
                                    : t('thread.queueEditRemove')
                                }
                                aria-label={
                                  item.synthetic
                                    ? t('thread.queueCancelAutoContinue')
                                    : t('thread.queueEditRemove')
                                }
                                disabled={removeDisabled}
                                onClick={() => void handleRemoveQueuedItem(item)}
                              >
                                {isRemovingThis ? (
                                  <span className="nara-spin" aria-hidden="true">
                                    <Loader2 size={11} />
                                  </span>
                                ) : (
                                  <X size={12} />
                                )}
                              </button>
                            )}
                          {canAct &&
                            (useQueueDropdownMenu ? (
                              <button
                                type="button"
                                className={`nara-queue-menu-trigger ${isMenuOpen ? 'is-open' : ''} ${queueMove.pending?.clientId === item.clientId ? 'is-moving' : ''}`}
                                data-queue-menu-trigger={item.clientId}
                                aria-label={t('thread.queueMoreActions')}
                                aria-haspopup="menu"
                                aria-expanded={isMenuOpen}
                                disabled={isBusyThis || queuePause.rowsLocked}
                                onClick={(e) => {
                                  if (isMenuOpen) {
                                    setOpenQueueMenu(null);
                                    return;
                                  }
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setOpenQueueMenu({
                                    clientId: item.clientId,
                                    bottom: window.innerHeight - rect.top + 6,
                                    right: Math.max(8, window.innerWidth - rect.right),
                                  });
                                }}
                              >
                                {isBusyThis ? (
                                  <span className="nara-spin" aria-hidden="true">
                                    <Loader2 size={12} />
                                  </span>
                                ) : (
                                  <ChevronDown size={13} />
                                )}
                              </button>
                            ) : (
                              <div className="nara-queue-item-actions">
                                {canMoveItem &&
                                  (['up', 'down'] as const).map((direction) => {
                                    const atEdge =
                                      direction === 'up' ? index === 0 : index === moveLimit - 1;
                                    const isPendingMove =
                                      queueMove.pending?.clientId === item.clientId &&
                                      queueMove.pending.direction === direction;
                                    const label = t(
                                      direction === 'up' ? 'thread.queueMoveUp' : 'thread.queueMoveDown',
                                    );
                                    return (
                                      <button
                                        key={direction}
                                        type="button"
                                        className={`nara-queue-action-btn nara-queue-move-btn ${isPendingMove ? 'is-pending' : ''}`}
                                        data-queue-move={direction}
                                        data-queue-move-id={item.clientId}
                                        data-tooltip={label}
                                        aria-label={label}
                                        aria-busy={isPendingMove || undefined}
                                        disabled={!isPendingMove && (atEdge || moveBlocked)}
                                        onClick={() => {
                                          const anchor = visibleQueue[direction === 'up' ? index - 1 : index + 1];
                                          if (anchor) void queueMove.move(item.clientId, anchor.clientId, direction, true);
                                        }}
                                      >
                                        {direction === 'up' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
                                      </button>
                                    );
                                  })}
                                {canEditItem && (
                                  <button
                                    type="button"
                                    className="nara-queue-action-btn"
                                    disabled={editDisabled}
                                    onClick={() => void handleEditQueuedItem(item)}
                                    data-tooltip={t('thread.queueEdit')}
                                    aria-label={t('thread.queueEdit')}
                                  >
                                    {isWithdrawingThis ? (
                                      <span className="nara-spin" aria-hidden="true">
                                        <Loader2 size={11} />
                                      </span>
                                    ) : (
                                      <Pencil size={12} />
                                    )}
                                  </button>
                                )}
                                {canSteerItem && (
                                  <button
                                    type="button"
                                    className="nara-queue-action-btn is-steer"
                                    disabled={steerDisabled}
                                    onClick={() => void handleSteerQueuedItem(item)}
                                    title={
                                      queuePause.executionPaused
                                        ? t('thread.queuePaused')
                                        : inputProjection.steerUnsupported
                                          ? t('thread.steerUnsupportedNotice')
                                          : undefined
                                    }
                                    data-tooltip={
                                      queuePause.executionPaused || inputProjection.steerUnsupported
                                        ? undefined
                                        : t('thread.queueSteer')
                                    }
                                    aria-label={t('thread.queueSteer')}
                                  >
                                    {isSteeringThis ? (
                                      <span className="nara-spin" aria-hidden="true">
                                        <Loader2 size={11} />
                                      </span>
                                    ) : (
                                      <CornerDownRight size={12} />
                                    )}
                                  </button>
                                )}
                                {canInlineRemoveEditable && (
                                  <button
                                    type="button"
                                    className="nara-input-icon-btn"
                                    disabled={removeDisabled}
                                    onClick={() => void handleRemoveQueuedItem(item)}
                                    data-tooltip={t('thread.queueEditRemove')}
                                    aria-label={t('thread.queueEditRemove')}
                                  >
                                    {isRemovingThis ? (
                                      <span className="nara-spin" aria-hidden="true">
                                        <Loader2 size={11} />
                                      </span>
                                    ) : (
                                      <Trash2 size={12} />
                                    )}
                                  </button>
                                )}
                              </div>
                            ))}
                        </div>
                      );
                    })}
                    {queuedPendingSends.map((entry) => {
                      const pendingText =
                        (entry.item.slashCommandRanges?.length
                          ? projectSlashCommandsInText(entry.item.text, entry.item.slashCommandRanges)
                          : entry.item.text) ||
                        (entry.item.filesCount
                          ? tp(entry.item.filesCount, 'thread.queueAttachmentCountOne', 'thread.queueAttachmentCount')
                          : '');
                      return (
                        <div
                          key={entry.userItem.key}
                          role="listitem"
                          className={`nara-input-queue-item is-pending ${entry.acked ? 'is-acked' : ''}`}
                          data-pending-client-id={entry.clientId}
                          aria-busy={!entry.acked || undefined}
                        >
                          <div className="nara-input-queue-item-body">
                            <span
                              className="nara-input-queue-item-text"
                              onPointerEnter={(e) => syncTruncatedTitle(e.currentTarget, pendingText)}
                            >
                              {pendingText}
                            </span>
                            {Boolean(entry.item.text) && Boolean(entry.item.filesCount) && (
                              <span className="nara-input-queue-item-files">
                                <Paperclip size={10} />
                                <span>{entry.item.filesCount}</span>
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}
          <div
            ref={composerBoxRef}
            className={`nara-composer-box nara-dock ${
              permissionPickerOpen ||
              modelPickerOpen ||
              slash.open ||
              switchingModel ||
              switchingPermission
                ? 'is-engaged'
                : ''
            } ${isDragOver ? 'is-drag-over' : ''} ${
              hideComposerForInteraction ? 'is-hidden-by-interaction' : ''
            } ${taskMoveFence ? 'is-task-moved' : ''}`}
            hidden={hideComposerForInteraction || Boolean(taskMoveFence)}
            inert={hideComposerForInteraction || Boolean(taskMoveFence) || undefined}
            aria-hidden={hideComposerForInteraction || taskMoveFence ? true : undefined}
            data-composer-busy={
              composerLocked ||
              attachments.items.length > 0 ||
              draft.trim().length > 0 ||
              hasAnyStashedDrafts
                ? 'true'
                : undefined
            }
          >
            {slash.open && slash.trigger.kind === 'slash' && (
              <SlashCommandPalette
                query={slash.trigger.query}
                commands={slash.filteredCommands}
                loading={slash.loading}
                showBuddyNewHint={Boolean(activeThread.isBuddyThread)}
                focusedIndex={slash.focusedIndex}
                listboxId={slash.listboxId}
                onFocusedIndexChange={slash.setFocusedIndex}
                onSelect={slash.onSelectCommand}
                onClose={slash.onClosePalette}
                composerContainerRef={composerBoxRef}
              />
            )}
            {isDragOver && (
              <div className="nara-composer-drop-overlay is-card" aria-hidden="true">
                <Paperclip size={15} />
                <span>{t('composer.attachDropHint')}</span>
              </div>
            )}
            <div className="nara-dock-body">
              <ComposerAttachmentTray
                items={attachments.items}
                disabled={composerLocked}
                onRemove={(id) => {
                  invalidatePendingSend();
                  attachments.removeItem(id);
                }}
                onRetry={attachments.retryItem}
                onPreviewImage={setLightboxImage}
              />
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                tabIndex={-1}
                disabled={composerLocked}
                onChange={(e) => {
                  if (!composerLocked && e.target.files && e.target.files.length > 0) {
                    invalidatePendingSend();
                    attachments.addFiles(e.target.files);
                  }
                  e.target.value = '';
                }}
              />
              <MarkdownComposer
                ref={composerRef}
                className="nara-composer-textarea"
                placeholder={
                  activeThread.executorOnline
                    ? isStreaming
                      ? t('thread.composerInTurnPlaceholder')
                      : t('thread.composerPlaceholder')
                    : executorPresence === 'checking'
                      ? t('thread.composerCheckingPlaceholder', { device: activeThread.executorName })
                      : t('thread.composerOfflinePlaceholder', { device: activeThread.executorName })
                }
                ariaLabel={
                  activeThread.executorOnline
                    ? isStreaming
                      ? t('thread.composerInTurnPlaceholder')
                      : t('thread.composerPlaceholder')
                    : executorPresence === 'checking'
                      ? t('thread.composerCheckingPlaceholder', { device: activeThread.executorName })
                      : t('thread.composerOfflinePlaceholder', { device: activeThread.executorName })
                }
                value={draft}
                disabled={!acceptsInput || composerLocked}
                sendMode={sendMode}
                hasAttachments={attachments.readyAttachments.length > 0}
                ariaExpanded={slash.open}
                ariaControls={slash.open ? slash.listboxId : undefined}
                ariaActiveDescendant={slash.activeOptionId}
                slashCommands={slash.availableCommands}
                onSlashTriggerChange={slash.onTriggerChange}
                onKeyDownIntercept={slash.onKeyDownIntercept}
                onChange={(nextValue) => {
                  invalidatePendingSend();
                  setDraft(nextValue);
                  if (accountScopeRef.current) {
                    threadDraftSync.updateDraft(accountScopeRef.current, activeThread.id, {
                      text: nextValue,
                    });
                  }
                }}
                onPlainEnterSendChange={setPlainEnterSends}
                onPasteFiles={(files) => {
                  if (composerLocked) return;
                  invalidatePendingSend();
                  attachments.addFiles(files);
                }}
                onSubmit={() => {
                  void handleSubmit();
                }}
              />
            </div>
            <div className="nara-dock-tools">
              <div className="nara-dock-controls">
                <button
                  type="button"
                  className="nara-attach-btn"
                  disabled={!acceptsInput || composerLocked}
                  onClick={() => fileInputRef.current?.click()}
                  title={t('composer.attach')}
                  aria-label={t('composer.attach')}
                >
                  <Paperclip size={15} />
                </button>
                {showPermissionMenu && (
                  <PermissionPicker
                    modes={supportedPermissionModes}
                    value={displayedPermissionMode}
                    switching={switchingPermission}
                    disabled={!canSwitchPermission}
                    disabledTitle={
                      isReviewThread ? t('thread.permissionSwitchLockedReview') : null
                    }
                    open={permissionPickerOpen}
                    onOpenChange={(next) => {
                      setPermissionPickerOpen(next);
                      if (next) setModelPickerOpen(false);
                    }}
                    onSelect={handleSelectPermissionMode}
                  />
                )}
                <ModelPicker
                  catalog={modelCatalog}
                  selection={displayedModelSelection}
                  fallbackDisplay={fallbackModelDisplay}
                  committedDisplay={committedModelDisplay}
                  preparationStatus={
                    optimisticModelSelection ? undefined : modelSwitchIntent?.preparation
                  }
                  preparationError={
                    optimisticModelSelection
                      ? null
                      : (modelSwitchIntent?.preparationError ?? null)
                  }
                  loading={loadingModelCatalog}
                  switching={switchingModel}
                  disabled={!canSwitchModel}
                  disabledTitle={
                    isReviewThread
                      ? t('thread.modelSwitchLockedReview')
                      : isSshCodexThread
                        ? t('thread.modelSwitchLockedSshCodex')
                        : null
                  }
                  homeDeviceName={activeThread.executorName || null}
                  homeDeviceId={activeThread.executorId || null}
                  currentSource={currentModelSource}
                  open={modelPickerOpen}
                  onOpenChange={(next) => {
                    setModelPickerOpen(next);
                    if (next) setPermissionPickerOpen(false);
                  }}
                  onSelect={handleSelectModel}
                />
              </div>

              <LiveTokenRate
                key={`live-rate:${activeThread.id}`}
                threadId={activeThread.id}
                generation={liveGeneration}
                paused={Boolean(recoveryProgress)}
                active={inTurn && executorPresence === 'online' && !activeInteractionEntry}
              />

              <div
                className={`nara-dock-action ${
                  actionButton.kind === 'send' &&
                  !actionButton.loading &&
                  !awaitingTurnStart &&
                  !composerHasInput
                    ? 'is-idle'
                    : ''
                }`}
              >
                {actionButton.kind === 'stop' ? (
                  <button
                    type="button"
                    className="nara-stop-circle"
                    onClick={() => void handleAbort()}
                    disabled={actionButton.disabled}
                    title={actionButton.loading ? t('thread.stoppingTitle') : t('thread.stopTitle')}
                    aria-label={t('thread.stop')}
                  >
                    {actionButton.loading ? (
                      <span className="nara-spin" aria-hidden="true">
                        <Loader2 size={14} />
                      </span>
                    ) : (
                      <Square size={9} fill="currentColor" />
                    )}
                  </button>
                ) : (
                  <div className="nara-send-tooltip-wrap">
                    <button
                      type="button"
                      className="nara-send-circle"
                      onClick={() => void handleSubmit()}
                      disabled={actionButton.disabled}
                      aria-label={
                        actionButton.mode === 'enqueue' ? t('thread.queueSend') : t('thread.send')
                      }
                      aria-describedby={sendTooltipId}
                      aria-keyshortcuts={sendTooltip.ariaShortcut ?? undefined}
                    >
                      {actionButton.loading ? (
                        <span className="nara-spin" aria-hidden="true">
                          <Loader2 size={14} />
                        </span>
                      ) : (
                        <ArrowUp size={15} />
                      )}
                    </button>
                    <div id={sendTooltipId} className="nara-send-tooltip" role="tooltip">
                      <span>{sendTooltip.label}</span>
                      {sendTooltip.shortcut && (
                        <kbd className="nara-update-kbd" aria-hidden="true">
                          {sendTooltip.shortcut}
                        </kbd>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {openQueueMenu && (() => {
        const menuItem = inputProjection?.pendingQueue.find(
          (entry) => entry.clientId === openQueueMenu.clientId,
        );
        if (!menuItem || menuItem.synthetic) return null;
        const canEditItem = !menuItem.nonEditable && Boolean(onWithdrawQueuedInput);
        const canSteerItem = !menuItem.nonSteerable && Boolean(onSteerQueuedInput);
        const canRemoveItem = !menuItem.nonEditable && Boolean(onRemoveQueuedInput);
        const menuQueue = inputProjection?.pendingQueue ?? [];
        const menuIndex = menuQueue.indexOf(menuItem);
        const menuHeldIndex = menuQueue.findIndex((entry) => entry.held);
        const menuMoveLimit = menuHeldIndex >= 0 ? menuHeldIndex : menuQueue.length;
        const canMoveItem = queueMove.available && menuIndex >= 0 && menuIndex < menuMoveLimit;
        const canMoveUp = canMoveItem && menuIndex > 0;
        const canMoveDown = canMoveItem && menuIndex < menuMoveLimit - 1;
        const moveDisabled =
          queuePause.rowsLocked ||
          Boolean(inputProjection?.queueEditLocks?.includes(menuItem.clientId)) ||
          Boolean(inputProjection?.steeringQueueClientIds?.includes(menuItem.clientId)) ||
          queueMove.pending !== null ||
          steeringClientId !== null ||
          withdrawingEditClientId !== null ||
          removingClientId !== null;
        if (!canEditItem && !canSteerItem && !canRemoveItem && !canMoveUp && !canMoveDown) return null;
        const steerDisabled =
          !canSteerItem ||
          Boolean(inputProjection?.steerUnsupported) ||
          queuePause.executionPaused ||
          queuePause.rowsLocked ||
          steeringClientId !== null ||
          withdrawingEditClientId !== null ||
          removingClientId !== null;
        const editDisabled =
          !canEditItem ||
          queuePause.rowsLocked ||
          sending ||
          withdrawingEditClientId !== null ||
          removingClientId !== null ||
          steeringClientId !== null ||
          attachments.hasUploading ||
          attachments.hasFailed;
        const removeDisabled =
          !canRemoveItem ||
          queuePause.rowsLocked ||
          withdrawingEditClientId !== null ||
          removingClientId !== null ||
          steeringClientId !== null;
        return (
          <div
            ref={queueMenuRef}
            className="nara-queue-item-menu"
            role="menu"
            style={{ bottom: openQueueMenu.bottom, right: openQueueMenu.right }}
          >
            {canEditItem && (
              <button
                type="button"
                role="menuitem"
                className="nara-queue-menu-item"
                disabled={editDisabled}
                onClick={() => void handleEditQueuedItem(menuItem)}
              >
                <Pencil size={13} />
                <span>{t('thread.queueEdit')}</span>
              </button>
            )}
            {canSteerItem && (
              <button
                type="button"
                role="menuitem"
                className="nara-queue-menu-item is-steer"
                disabled={steerDisabled}
                title={
                  queuePause.executionPaused
                    ? t('thread.queuePaused')
                    : inputProjection?.steerUnsupported
                      ? t('thread.steerUnsupportedNotice')
                      : undefined
                }
                onClick={() => void handleSteerQueuedItem(menuItem)}
              >
                <CornerDownRight size={13} />
                <span>{t('thread.queueSteer')}</span>
              </button>
            )}
            {(['up', 'down'] as const)
              .filter((direction) => (direction === 'up' ? canMoveUp : canMoveDown))
              .map((direction) => (
                <button
                  key={direction}
                  type="button"
                  role="menuitem"
                  className="nara-queue-menu-item"
                  disabled={moveDisabled}
                  onClick={() => {
                    setOpenQueueMenu(null);
                    const anchor = menuQueue[direction === 'up' ? menuIndex - 1 : menuIndex + 1];
                    if (anchor) void queueMove.move(menuItem.clientId, anchor.clientId, direction, false);
                  }}
                >
                  {direction === 'up' ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
                  <span>{t(direction === 'up' ? 'thread.queueMoveUp' : 'thread.queueMoveDown')}</span>
                </button>
              ))}
            {canRemoveItem && (
              <button
                type="button"
                role="menuitem"
                className="nara-queue-menu-item is-danger"
                disabled={removeDisabled}
                onClick={() => void handleRemoveQueuedItem(menuItem)}
              >
                <Trash2 size={13} />
                <span>{t('thread.queueEditRemove')}</span>
              </button>
            )}
          </div>
        );
      })()}

      <SelectionToolbar
        rootRef={scrollRef}
        scopeKey={activeThread.id}
        shortcutBindings={shortcutBindings}
        active={!covered && isChatTabActive}
        canReply={acceptsInput && !composerLocked && !hideComposerForInteraction}
        onReply={handleReplyToSelection}
        onCopied={handleSelectionCopied}
      />
      <ImageLightbox target={lightboxImage} onClose={() => setLightboxImage(null)} />
      {filePreview && (
        <NaraHashLinkProvider
          onNavigateHash={(hash) => {
            setFilePreview(null);
            handleThreadHashNavigate(hash);
          }}
          resolveHashHref={resolveThreadHashHref}
        >
          {navigateInternal ? (
            <NaraLinkNavigationProvider
              onNavigate={(target) => {
                setFilePreview(null);
                navigateInternal(target);
              }}
            >
              <FilePreviewModal
                key={filePreview.fetchUrl}
                agentRunning={inTurn}
                target={filePreview}
                mediaContext={{
                  executorId: activeThread.executorId,
                  executorOnline: activeThread.executorOnline,
                  workingDir: activeThread.workingDir,
                  projectDir: activeThread.projectDir,
                  sessionId: activeThread.sessionId,
                  remoteHostId: activeThread.remoteHostId,
                }}
                onClose={() => setFilePreview(null)}
              />
            </NaraLinkNavigationProvider>
          ) : (
            <FilePreviewModal
              key={filePreview.fetchUrl}
              agentRunning={inTurn}
              target={filePreview}
              mediaContext={{
                executorId: activeThread.executorId,
                executorOnline: activeThread.executorOnline,
                workingDir: activeThread.workingDir,
                projectDir: activeThread.projectDir,
                sessionId: activeThread.sessionId,
                remoteHostId: activeThread.remoteHostId,
              }}
              onClose={() => setFilePreview(null)}
            />
          )}
        </NaraHashLinkProvider>
      )}
    </NaraHashLinkProvider>
  );
}
