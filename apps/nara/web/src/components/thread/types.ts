import type { ReactNode } from 'react';
import type { UnsentInputMutation } from '@cindy/device-link';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import type { NaraSerializedAttachment } from '../../attachments';
import type { BackgroundToolWaitStatus } from '../../backgroundToolWait';
import type { StashedComposerDraft } from '../../composerState';
import type { HistoryWorkReference } from '../../historyView';
import type { MessageKey } from '../../i18n';
import type { LiveGeneration } from '../../liveGeneration';
import type { ModelRetryProgress } from '../../modelRetry';
import type { WebPluginAuthIdentity } from '../../net/pluginOauthClient';
import type { ThreadSessionUsageSnapshot } from '../../net/threadLiveState';
import type { MessageSenderHome } from '../../orca';
import type { PendingThreadCreation } from '../../pendingThreadCreation';
import type { DefaultPermissionMode, SharedPermissionMode } from '../../permissionMode';
import type { QueueMoveDirection } from '../../queueMove';
import type { StatusTab, ThreadUrlAnchorContext } from '../../router';
import type { ComposerSendMode, ShortcutBindings } from '../../shortcuts';
import type { SlashCommandRange } from '../../slashCommands';
import type { StreamingState } from '../../streamingReconcile';
import type { ThreadLiveTelemetrySource } from '../../threadSessionStore';
import type { ThreadRightSidebarController } from '../ThreadRightSidebar';
import type { ThreadFeatureTab, ThreadFeatureTabKind } from '../../threadTabs';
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
} from '../../types';

export interface ThreadSendOptions {
  clientId?: string;
  slashCommandRanges?: readonly SlashCommandRange[];
  planMode?: boolean;
}

export interface ThreadViewProps {
  accountScope?: string;
  authIdentity?: WebPluginAuthIdentity | null;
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
  backgroundToolWait?: BackgroundToolWaitStatus | null;
  liveGeneration?: LiveGeneration | null;
  telemetrySource?: ThreadLiveTelemetrySource | null;
  sessionUsage?: ThreadSessionUsageSnapshot | null;
  awaitingTurnStart?: boolean;
  loadingMessages: boolean;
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
  headerTitle?: string;
  leadingControl?: ReactNode;
  headerExtraAction?: ReactNode;
  rightSidebar?: ThreadRightSidebarController;
  executorDevice?: RunnerDevice | null;
  knownDevices?: readonly RunnerDevice[];
  executorHasSyncError?: boolean;
  legacyTransportConfirmed?: boolean;
  agentNetPromptDismissed?: boolean;
  onDismissAgentNetPrompt?: (deviceId: string) => void;
  onOpenDeviceStatus?: (tab: StatusTab) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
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
    opts?: ThreadSendOptions,
  ) => Promise<void>;
  onAbort: () => Promise<void>;
  onResumeQueue?: () => Promise<void>;
  onRetryInputError?: (
    confirmedRecoveryClientId: string | null,
    expectedTailRecoveryId?: string,
  ) => Promise<void>;
  onClearInputError?: (expectedTailRecoveryId?: string) => Promise<void>;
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
    options?: { editLockId?: string },
  ) => Promise<(ThreadInputProjection & { editLockId?: string }) | null>;
  onSteerQueuedInput?: (item: QueuedInputItem) => Promise<boolean>;
  onEditPendingCreation?: () => void;
  onRetryPendingCreation?: () => void;
  onDismissPendingCreation?: () => void;
  onArchiveToggle: () => Promise<void>;
  archiveDisabled?: boolean;
  onResolveInteraction: (requestId: string, decision: unknown) => Promise<void>;
  threadSchedules?: readonly UnifiedSchedule[];
  onToggleSchedulePause?: (schedule: UnifiedSchedule) => Promise<void>;
  onRunScheduleNow?: (schedule: UnifiedSchedule) => Promise<RunScheduleNowResult>;
  onDeleteSchedule?: (schedule: UnifiedSchedule) => Promise<void>;
  onOpenAutomation?: (schedule: UnifiedSchedule) => void;
  onOpenAutomationById?: (executorId: string, scheduleId: string) => void;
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
  onPluginPageReady?: (threadId: string, ready: boolean) => void;
  canEnableOrcaTeam?: boolean;
  orcaTeamActive?: boolean;
  onEnableOrcaTeam?: () => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}

export interface ApplyWithdrawnPromptArgs {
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

export interface PendingQueueWithdrawalRecord {
  withdrawalId: string;
  editLockId?: string;
  legacyUnlockSent?: boolean;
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

export interface InFlightSubmission {
  scope: string | undefined;
  threadId: string;
  clientId: string;
  text: string;
  attachmentsKey: string;
}

export interface OpenQueueMenuState {
  clientId: string;
  bottom: number;
  right: number;
}

const FEATURE_TAB_LABEL_KEYS: Record<ThreadFeatureTabKind, MessageKey> = {
  portal: 'thread.tab.portal',
  terminal: 'thread.tab.terminal',
  files: 'thread.tab.files',
  changes: 'workspace.changes.title',
  'remote-desktop': 'thread.tab.remoteDesktop',
  artifacts: 'thread.tab.artifacts',
  subagent: 'thread.tab.subagent',
  file: 'thread.tab.file',
};

export const MAX_KEPT_FILE_TABS = 6;
export const EMPTY_STASHED_DRAFTS: readonly StashedComposerDraft[] = [];
export const NO_PENDING_INTERACTIONS: PendingInteractionEntry[] = [];
export const NO_KNOWN_DEVICES: readonly RunnerDevice[] = [];

export function featureTabLabel(tab: ThreadFeatureTab, t: (key: MessageKey) => string): string {
  return tab.title?.trim() || t(FEATURE_TAB_LABEL_KEYS[tab.kind]);
}

export function isDesktopPlatform(platform: string | undefined): boolean {
  return (
    platform === 'darwin' || platform === 'win32' || platform === 'linux' || platform === 'desktop'
  );
}

export function isCancelledByStop(err: unknown): boolean {
  return Boolean(
    err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP',
  );
}

export function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
