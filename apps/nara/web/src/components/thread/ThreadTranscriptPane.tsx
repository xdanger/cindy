import {
  Fragment,
  type MutableRefObject,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { AlertCircle, ArrowDown, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import type { UnsentInputMutation } from '@cindy/device-link';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { FilePreviewTarget } from '../../filePreview';
import type { HistoryWorkReference } from '../../historyView';
import { useI18n } from '../../i18n';
import type { MessageSenderHome } from '../../orca';
import type { PendingSend } from '../../pendingSends';
import type { ThreadPrEntry } from '../../prStatus';
import { isRelayFoldOpen, relayElementKey, type RelayFoldRow } from '../../relayFold';
import { RichAnswerHostProvider, type RichAnswerHost } from '../../richAnswerHost';
import type { StartedTask } from '../../startedTaskReceipt';
import { buildMessageShareUrl } from '../../threadContextMenuModel';
import type { TranscriptItem, TranscriptToolMedia } from '../../transcriptModel';
import type { WorkFoldChild } from '../../turnFold';
import type { RawMessage, ThreadInputProjection, UnifiedThread } from '../../types';
import type { TimelineRow, UnsentTimelineRow } from '../../unsentInputs';
import type { LightboxImageTarget } from '../ComposerAttachments';
import { ToolMediaStrip } from '../DesktopMediaViews';
import { MarkdownResizedContext } from '../MarkdownProse';
import { PrStatusPanel } from '../PrStatusPanel';
import { RelayFold } from '../RelayFold';
import { RouteDeviceNameContext } from '../RouteDivider';
import { Spinner } from '../Spinner';
import { StartedTaskLinks } from '../StartedTaskLinks';
import { TurnFold, type WorkReveal } from '../TurnFold';
import { TranscriptItemRow } from './TranscriptItemRow';
import type { TranscriptActionMeta } from './useThreadTranscriptHelpers';

export interface ThreadTranscriptPaneProps {
  activeThread: UnifiedThread;
  buddyId: string | null;
  workScope: string;
  isChatTabActive: boolean;
  inTurn: boolean;
  aborting: boolean;
  switchingModel: boolean;
  switchingPermission: boolean;
  loadingMessages: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  autoBackfillPaused: boolean;
  transcriptItemsLength: number;
  timelineRowsLength: number;
  displayRows: readonly (TimelineRow | RelayFoldRow)[];
  tailPendingSends: readonly PendingSend[];
  startedTasksByKey: ReadonlyMap<string, StartedTask[]>;
  transcriptActionMeta: TranscriptActionMeta;
  inputProjection: ThreadInputProjection | null;
  unsentActions: Readonly<Record<string, UnsentInputMutation>>;
  expandedWorkKeys: ReadonlySet<string>;
  onToggleWorkFold: (key: string) => void;
  onToggleRelayFold: (row: RelayFoldRow) => void;
  threadCanDeleteMessage: boolean;
  forkingMessageClientId: string | null;
  hasForkHandler: boolean;
  hasDeleteHandler: boolean;
  hasOpenSenderHandler: boolean;
  onForkAtMessage: (messageClientId: string, draftText?: string) => void;
  onDeleteAtMessage: (messageClientId: string) => void;
  onMessageLinkCopied: (ok: boolean) => void;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onOpenFile: (target: FilePreviewTarget) => void;
  onOpenSettingsLink: (target: SettingsNavigationTarget) => Promise<void>;
  onOpenAutomationById?: (executorId: string, scheduleId: string) => void;
  onOpenSender: (sender: MessageSender) => void;
  resolveMessageSenderHome?: (
    thread: UnifiedThread,
    sender: MessageSender,
  ) => MessageSenderHome | undefined;
  onLoadWorkDetails?: (
    ref: HistoryWorkReference & { revision?: string },
    opts?: { signal?: AbortSignal; after?: string },
  ) => Promise<{ messages: RawMessage[]; complete: boolean; nextCursor?: string | null }>;
  workDetailsInvalidationRev?: number;
  hasMutateUnsentHandler: boolean;
  onMutateUnsent: (mutation: UnsentInputMutation) => Promise<void>;
  trailingTurnRow: 'retrying' | 'pulse' | null;
  recoveryLabel: string | null;
  prEntries: readonly ThreadPrEntry[];
  answerHost: RichAnswerHost;
  onReplyResized: (block: HTMLElement, grewBy: number) => void;
  routeDeviceName: (deviceId: string) => string | null;
  scrollRef: MutableRefObject<HTMLDivElement | null>;
  showScrollToBottom: boolean;
  onScrollToBottom: (behavior?: ScrollBehavior) => void;
  onTriggerManualLoadOlder: () => void;
  onScroll: () => void;
  onWheel: (e: ReactWheelEvent<HTMLDivElement>) => void;
  onTouchStart: (e: ReactTouchEvent<HTMLDivElement>) => void;
  onTouchMove: (e: ReactTouchEvent<HTMLDivElement>) => void;
  onTouchEnd: () => void;
}

export function ThreadTranscriptPane({
  activeThread,
  buddyId,
  workScope,
  isChatTabActive,
  inTurn,
  aborting,
  switchingModel,
  switchingPermission,
  loadingMessages,
  hasMoreOlder,
  loadingOlder,
  autoBackfillPaused,
  transcriptItemsLength,
  timelineRowsLength,
  displayRows,
  tailPendingSends,
  startedTasksByKey,
  transcriptActionMeta,
  inputProjection,
  unsentActions,
  expandedWorkKeys,
  onToggleWorkFold,
  onToggleRelayFold,
  threadCanDeleteMessage,
  forkingMessageClientId,
  hasForkHandler,
  hasDeleteHandler,
  hasOpenSenderHandler,
  onForkAtMessage,
  onDeleteAtMessage,
  onMessageLinkCopied,
  onPreviewImage,
  onOpenFile,
  onOpenSettingsLink,
  onOpenAutomationById,
  onOpenSender,
  resolveMessageSenderHome,
  onLoadWorkDetails,
  workDetailsInvalidationRev,
  hasMutateUnsentHandler,
  onMutateUnsent,
  trailingTurnRow,
  recoveryLabel,
  prEntries,
  answerHost,
  onReplyResized,
  routeDeviceName,
  scrollRef,
  showScrollToBottom,
  onScrollToBottom,
  onTriggerManualLoadOlder,
  onScroll,
  onWheel,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
}: ThreadTranscriptPaneProps) {
  const { t } = useI18n();
  const messageOrigin = typeof window !== 'undefined' ? window.location.origin : '';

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
        canFork={transcriptActionMeta.canForkRow[idx] && hasForkHandler}
        canDelete={threadCanDeleteMessage && Boolean(clientId) && hasDeleteHandler}
        deleteBlocked={inTurn}
        forking={Boolean(clientId && forkingMessageClientId === clientId)}
        copyLinkText={copyLinkText}
        onFork={hasForkHandler ? onForkAtMessage : undefined}
        onDelete={hasDeleteHandler ? onDeleteAtMessage : undefined}
        onCopiedLink={onMessageLinkCopied}
        onPreviewImage={onPreviewImage}
        onOpenFile={onOpenFile}
        onOpenSettingsLink={onOpenSettingsLink}
        onOpenAutomationById={onOpenAutomationById}
        onOpenSender={hasOpenSenderHandler ? onOpenSender : undefined}
        senderHome={
          item.kind === 'user' && item.sender
            ? resolveMessageSenderHome?.(activeThread, item.sender)
            : undefined
        }
        startedTasks={
          !inFold && item.kind === 'assistant' ? startedTasksByKey.get(item.key) : undefined
        }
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
      pending?.clientId === clientId && pending.generation === entry.generation
        ? pending.action
        : null;
    const hostSavingRetry = Boolean(
      inputProjection?.queueInteractionLocks?.some((lock) => lock.startsWith('unsent-retry:')),
    );
    const disabled = !activeThread.executorOnline || pending !== null || hostSavingRetry;
    const retryDisabled = disabled || aborting || switchingModel || switchingPermission;
    const mutate = (action: UnsentInputMutation['action']) =>
      void onMutateUnsent({ action, clientId, generation: entry.generation });
    return (
      <div key={row.key} className="nara-unsent-row" data-unsent-client-id={clientId}>
        {renderTranscriptItem(row.item, Number.NaN, false)}
        <div className="nara-unsent-status">
          <AlertCircle size={12} aria-hidden="true" />
          <span>{t('thread.unsentLabel')}</span>
          {hasMutateUnsentHandler && (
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
      onPreviewImage={onPreviewImage}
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
          onToggle={onToggleWorkFold}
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

  return (
    <div className="nara-thread-body-wrap">
      {loadingOlder && transcriptItemsLength > 0 && (
        <div className="nara-history-loader" role="status" aria-label={t('thread.loadingOlder')}>
          <Spinner size={13} />
        </div>
      )}
      <div
        ref={scrollRef}
        className="nara-thread-scroll"
        onScroll={onScroll}
        onWheel={onWheel}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        <RichAnswerHostProvider value={answerHost}>
          <MarkdownResizedContext.Provider value={onReplyResized}>
            <RouteDeviceNameContext.Provider value={routeDeviceName}>
              <div className="nara-thread-column">
                {hasMoreOlder &&
                  !loadingOlder &&
                  !loadingMessages &&
                  transcriptItemsLength > 0 &&
                  autoBackfillPaused && (
                    <div className="nara-load-older-wrap">
                      <button
                        type="button"
                        className="nara-load-older-btn"
                        onClick={onTriggerManualLoadOlder}
                      >
                        {t('thread.loadOlder')}
                      </button>
                    </div>
                  )}
                {loadingMessages && timelineRowsLength === 0 && tailPendingSends.length === 0 ? (
                  <div
                    className="nara-empty-muted"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 8,
                    }}
                  >
                    <Spinner size={14} />
                    <span>{t('thread.loadingMessages')}</span>
                  </div>
                ) : timelineRowsLength === 0 && tailPendingSends.length === 0 && !inTurn ? (
                  <div className="nara-empty-muted">{t('thread.emptyMessages')}</div>
                ) : (
                  displayRows.map((row) =>
                    row.kind === 'relay' ? (
                      <RelayFold
                        key={relayElementKey(row)}
                        row={row}
                        expanded={isRelayFoldOpen(row, expandedWorkKeys)}
                        onToggle={onToggleRelayFold}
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
                  <div
                    className="nara-turn-pulse is-retrying"
                    role="status"
                    title={recoveryLabel ?? undefined}
                  >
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
          onClick={() => onScrollToBottom('smooth')}
          title={t('thread.scrollToBottom')}
          aria-label={t('thread.scrollToBottom')}
        >
          <ArrowDown size={15} />
        </button>
      )}
    </div>
  );
}
