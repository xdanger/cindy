import { Fragment, useLayoutEffect, useMemo, useRef, type ComponentProps, type ReactNode } from 'react';
import { ArrowDown, RefreshCw } from 'lucide-react';
import type { UnsentInputMutation } from '@cindy/device-link';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import {
  GhostCardRegistryProvider,
  collectWorkFoldGhostCardIds,
  filterGhostCardToolMedia,
  filterWorkFoldRowForGhostCards,
  useGhostCardDisplayRecords,
} from '../../ghostCards/ghostCardRegistry';
import { localizeCodedError } from '../../codedError';
import type { ThreadWorkDetailRef, ThreadWorkDetailsResult } from '../../net/runtimeContract';
import { useI18n } from '../../i18n';
import type { TurnChangeSetSummary } from '../../net/gitReview';
import type { MessageSenderHome } from '../../orca';
import { ATTACHMENT_LOST } from '../../outbox';
import type { PendingSend } from '../../pendingSends';
import { isRelayFoldOpen, relayElementKey, type RelayFoldRow } from '../../relayFold';
import { RichAnswerHostProvider } from '../../richAnswerHost';
import { createRouteProviderNameLookup } from '../../routeDivider';
import type { StartedTask } from '../../startedTaskReceipt';
import { buildMessageShareUrl } from '../../threadContextMenuModel';
import type { GeneratedFileEntry, TranscriptItem, TranscriptToolMedia } from '../../transcriptModel';
import type { WorkFoldChild, WorkFoldRow } from '../../turnFold';
import type { RawMessage, ThreadInputProjection, UnifiedThread } from '../../types';
import type { TimelineRow, UnsentTimelineRow } from '../../unsentInputs';
import type { TurnChangeSetsController } from '../../useTurnChangeSets';
import type { LightboxImageTarget } from '../ComposerAttachments';
import { ToolMediaStrip } from '../DesktopMediaViews';
import { GeneratedFilesCard } from '../GeneratedFilesCard';
import { MarkdownResizedContext } from '../MarkdownProse';
import { RelayFold } from '../RelayFold';
import { RouteDeviceNameContext, RouteProviderNameContext } from '../RouteDivider';
import { OutboxMarker } from '../OutboxMarker';
import { PendingSendMarker } from './PendingSendMarker';
import { Spinner } from '../Spinner';
import { StartedTaskLinks } from '../StartedTaskLinks';
import { TurnChangesCard } from '../TurnChangesCard';
import { TurnFold, type WorkReveal } from '../TurnFold';
import {
  createAssistantKeyTracker,
  resolveStableAssistantKeys,
} from './stableAssistantKeys';
import { useUnseenMessages } from '../../threadNav/unseenMessages';
import { TranscriptItemRow } from './TranscriptItemRow';
import type { OutboxActions } from './useThreadOutbox';
import type { useQueuedItemEditor } from './useQueuedItemEditor';
import type { useThreadModelSwitchQueue } from './useThreadModelSwitchQueue';
import type { useThreadScrollPagination } from './useThreadScrollPagination';
import type { useThreadTranscriptHelpers } from './useThreadTranscriptHelpers';

export interface ThreadTranscriptPaneProps {
  activeThread: UnifiedThread;
  accountScope?: string;
  buddyId: string | null;
  workScope: string;
  isChatTabActive: boolean;
  chatSurfaceVisible?: boolean;
  surfaceCovered?: boolean;
  hasPendingInteraction?: boolean;
  inTurn: boolean;
  aborting: boolean;
  inputBlocked?: boolean;
  loadingMessages: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  transcriptItemsLength: number;
  timelineRowsLength: number;
  displayRows: readonly (TimelineRow | RelayFoldRow)[];
  tailPendingSends: readonly PendingSend[];
  startedTasksByKey: ReadonlyMap<string, StartedTask[]>;
  generatedFilesByKey?: ReadonlyMap<string, GeneratedFileEntry[]>;
  turnChangeSetsByKey?: ReadonlyMap<string, readonly TurnChangeSetSummary[]>;
  turnChanges?: TurnChangeSetsController;
  canEnableOrcaTeam?: boolean;
  orcaTeamActive?: boolean;
  onEnableOrcaTeam?: () => void;
  inputProjection: ThreadInputProjection | null;
  expandedWorkKeys: ReadonlySet<string>;
  onToggleWorkFold: (key: string) => void;
  onToggleRelayFold: (row: RelayFoldRow) => void;
  threadCanDeleteMessage: boolean;
  forkingMessageClientId: string | null;
  hasForkHandler: boolean;
  hasDeleteHandler: boolean;
  hasOpenSenderHandler: boolean;
  hasMutateUnsentHandler: boolean;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onOpenAutomationById?: (executorId: string, scheduleId: string) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
  resolveMessageSenderHome?: (
    thread: UnifiedThread,
    sender: MessageSender,
  ) => MessageSenderHome | undefined;
  onLoadWorkDetails?: (
    ref: ThreadWorkDetailRef,
    opts?: { signal?: AbortSignal; after?: string },
  ) => Promise<ThreadWorkDetailsResult>;
  workDetailsInvalidationRev?: number;
  trailingTurnRow: 'retrying' | 'waiting' | 'pulse' | null;
  recoveryLabel: string | null;
  providerGuidance?: string;
  waitingLabel?: string | null;
  onChooseAnotherModelForTailError?: () => void;
  modelQueue: ReturnType<typeof useThreadModelSwitchQueue>;
  queueEditor: ReturnType<typeof useQueuedItemEditor>;
  outbox: OutboxActions;
  offlineReason: string;
  withdrawingEdit: boolean;
  helpers: ReturnType<typeof useThreadTranscriptHelpers>;
  scroll: ReturnType<typeof useThreadScrollPagination>;
  overlay?: ReactNode;
}

function FilteredWorkMediaStrip({
  media,
  mediaContext,
  visible,
  cacheScope,
  onPreviewImage,
  onPreviewFile,
}: {
  media: readonly TranscriptToolMedia[];
  mediaContext: {
    executorId: string;
    executorOnline: boolean;
    workingDir?: string | null;
    projectDir?: string | null;
    sessionId?: string | null;
    remoteHostId?: string | null;
  };
  visible: boolean;
  cacheScope: string;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onPreviewFile?: ComponentProps<typeof ToolMediaStrip>['onPreviewFile'];
}) {
  const cardIds = media
    .map((entry) => entry.ghostCardId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const records = useGhostCardDisplayRecords(cardIds);
  const filtered = cardIds.length > 0 ? filterGhostCardToolMedia(media, records) : media;
  if (filtered.length === 0) return null;
  return (
    <ToolMediaStrip
      media={filtered}
      mediaContext={mediaContext}
      visible={visible}
      cacheScope={cacheScope}
      onPreviewImage={onPreviewImage}
      onPreviewFile={onPreviewFile}
    />
  );
}

function FilteredTurnFold({
  row,
  expanded,
  onToggle,
  visible,
  scope,
  renderChild,
  renderRunningChild,
  renderMedia,
  childKeyOf,
}: {
  row: WorkFoldRow;
  expanded: boolean;
  onToggle: (key: string) => void;
  visible: boolean;
  scope: string;
  renderChild: (child: WorkFoldChild, liveTail: boolean, reveal?: WorkReveal) => ReactNode;
  renderRunningChild?: (child: WorkFoldChild) => ReactNode;
  renderMedia: (media: readonly TranscriptToolMedia[], cacheScope: string) => ReactNode;
  childKeyOf?: (child: WorkFoldChild) => string;
}) {
  const cardIds = collectWorkFoldGhostCardIds(row);
  const records = useGhostCardDisplayRecords(cardIds);
  const filteredRow =
    cardIds.length > 0 ? filterWorkFoldRowForGhostCards(row, records) : row;
  if (!filteredRow) return null;
  if (
    cardIds.length > 0 &&
    !filteredRow.children.some(
      (child) =>
        child.item.kind === 'activity' ||
        (child.item.kind === 'assistant' && child.item.failedAttempt === true),
    )
  ) {
    return <>{filteredRow.children.map((child) => renderChild(child, false))}</>;
  }
  return (
    <TurnFold
      row={filteredRow}
      expanded={expanded}
      onToggle={onToggle}
      visible={visible}
      scope={scope}
      renderChild={renderChild}
      renderRunningChild={renderRunningChild}
      renderMedia={renderMedia}
      childKeyOf={childKeyOf}
    />
  );
}

export function ThreadTranscriptPane({
  activeThread,
  accountScope,
  buddyId,
  workScope,
  isChatTabActive,
  chatSurfaceVisible,
  surfaceCovered = false,
  hasPendingInteraction = false,
  inTurn,
  aborting,
  inputBlocked = false,
  loadingMessages,
  hasMoreOlder,
  loadingOlder,
  transcriptItemsLength,
  timelineRowsLength,
  displayRows,
  tailPendingSends,
  startedTasksByKey,
  generatedFilesByKey,
  turnChangeSetsByKey,
  turnChanges,
  canEnableOrcaTeam,
  orcaTeamActive,
  onEnableOrcaTeam,
  inputProjection,
  expandedWorkKeys,
  onToggleWorkFold,
  onToggleRelayFold,
  threadCanDeleteMessage,
  forkingMessageClientId,
  hasForkHandler,
  hasDeleteHandler,
  hasOpenSenderHandler,
  hasMutateUnsentHandler,
  onPreviewImage,
  onOpenAutomationById,
  onToast,
  resolveMessageSenderHome,
  onLoadWorkDetails,
  workDetailsInvalidationRev,
  trailingTurnRow,
  recoveryLabel,
  providerGuidance,
  waitingLabel = null,
  onChooseAnotherModelForTailError,
  modelQueue,
  queueEditor,
  outbox,
  offlineReason,
  withdrawingEdit,
  helpers,
  scroll,
  overlay,
}: ThreadTranscriptPaneProps) {
  const { switchingModel, switchingPermission, threadRunnerMeta } = modelQueue;
  const { executorId } = activeThread;
  const providers = threadRunnerMeta?.providers;
  const remoteCatalogs = threadRunnerMeta?.remoteCatalogs;
  const routeProviderName = useMemo(
    () => createRouteProviderNameLookup(executorId, providers, remoteCatalogs),
    [executorId, providers, remoteCatalogs],
  );
  const {
    unsentActions,
    handleMutateUnsent: onMutateUnsent,
    handleEditUnsent: onEditUnsent,
  } = queueEditor;
  const {
    transcriptActionMeta,
    handleForkAtMessage: onForkAtMessage,
    handleDeleteAtMessage: onDeleteAtMessage,
    handleMessageLinkCopied: onMessageLinkCopied,
    handleOpenFile: onOpenFile,
    handleOpenSettingsLink: onOpenSettingsLink,
    handleOpenSender: onOpenSender,
    answerHost,
    routeDeviceName,
  } = helpers;
  const {
    autoBackfillPaused,
    handleReplyResized: onReplyResized,
    scrollRef,
    showScrollToBottom,
    scrollToBottom: onScrollToBottom,
    triggerManualLoadOlder: onTriggerManualLoadOlder,
    handleTranscriptScroll: onScroll,
    handleTranscriptWheel: onWheel,
    handleTranscriptTouchStart: onTouchStart,
    handleTranscriptTouchMove: onTouchMove,
    handleTranscriptTouchEnd: onTouchEnd,
  } = scroll;
  const { t, tp, locale } = useI18n();
  const assistantKeyTrackerRef = useRef(createAssistantKeyTracker(activeThread.id));
  const stableAssistantKeys = resolveStableAssistantKeys(
    assistantKeyTrackerRef.current,
    activeThread.id,
    displayRows,
  );
  const stableRowKeyForItem = (item: TranscriptItem): string =>
    item.kind === 'assistant' ? (stableAssistantKeys.get(item.key) ?? item.key) : item.key;
  const unseen = useUnseenMessages(
    activeThread.id,
    displayRows.map((row) =>
      row.kind === 'item'
        ? {
            key: stableRowKeyForItem(row.item),
            counts: row.item.kind === 'assistant' || row.item.kind === 'user',
          }
        : { key: row.key, counts: false },
    ),
    showScrollToBottom,
  );
  const unseenLabel =
    unseen > 0
      ? tp(unseen, 'thread.newMessagesOne', 'thread.newMessages', { count: unseen })
      : t('thread.scrollToBottom');
  const previousTail = useRef<readonly PendingSend[]>([]);
  useLayoutEffect(() => {
    const previous = previousTail.current;
    previousTail.current = tailPendingSends;
    for (const entry of previous) {
      if (entry.acked || tailPendingSends.some((next) => next.clientId === entry.clientId)) continue;
      const rows = scrollRef.current?.querySelectorAll<HTMLElement>('.nara-msg-user-row[data-message-client-id]');
      const row = rows && Array.from(rows).find((node) => node.dataset.messageClientId === entry.clientId);
      row?.querySelector('.nara-msg-user-bubble')?.animate?.(
        [{ opacity: 'var(--nara-pending-opacity)' }, { opacity: 1 }],
        { duration: 280, easing: 'ease-out' },
      );
    }
  }, [tailPendingSends, scrollRef]);
  const messageOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const lastDisplayRow = displayRows[displayRows.length - 1];
  const tailErrorKey =
    onChooseAnotherModelForTailError &&
    tailPendingSends.length === 0 &&
    lastDisplayRow &&
    lastDisplayRow.kind === 'item' &&
    lastDisplayRow.item.kind === 'error'
      ? lastDisplayRow.item.key
      : null;

  const renderTranscriptItem = (
    item: TranscriptItem,
    idx: number,
    inFold: boolean,
    headless = false,
    reveal?: WorkReveal,
    runningToolsOnly = false,
  ) => {
    const clientId = item.kind === 'user' || item.kind === 'assistant' ? item.clientId : undefined;
    const copyLinkText =
      clientId && messageOrigin
        ? buildMessageShareUrl(activeThread, clientId, messageOrigin, buddyId)
        : undefined;
    const stableKey = stableRowKeyForItem(item);
    return (
      <TranscriptItemRow
        key={stableKey}
        cacheScope={stableKey}
        item={item}
        executorId={activeThread.executorId}
        executorOnline={activeThread.executorOnline}
        accountScope={accountScope}
        workingDir={activeThread.workingDir}
        projectDir={activeThread.projectDir}
        sessionId={activeThread.sessionId}
        remoteHostId={activeThread.remoteHostId}
        visible={isChatTabActive}
        interactiveVisible={chatSurfaceVisible ?? isChatTabActive}
        surfaceCovered={surfaceCovered}
        hasPendingInteraction={hasPendingInteraction}
        inFold={inFold}
        headless={headless}
        runningToolsOnly={runningToolsOnly}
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
        onToast={onToast}
        senderHome={
          item.kind === 'user' && item.sender
            ? resolveMessageSenderHome?.(activeThread, item.sender)
            : undefined
        }
        startedTasks={
          !inFold && item.kind === 'assistant' ? startedTasksByKey.get(item.key) : undefined
        }
        canEnableOrcaTeam={canEnableOrcaTeam}
        orcaTeamActive={orcaTeamActive}
        onEnableOrcaTeam={onEnableOrcaTeam}
        onLoadWorkDetails={onLoadWorkDetails}
        workDetailsInvalidationRev={workDetailsInvalidationRev}
        onChooseAnotherModel={
          !inFold && item.kind === 'error' && item.key === tailErrorKey
            ? onChooseAnotherModelForTailError
            : undefined
        }
        switchingModel={item.kind === 'error' ? switchingModel : undefined}
      />
    );
  };

  const threadMediaContext = {
    executorId: activeThread.executorId,
    executorOnline: activeThread.executorOnline,
    workingDir: activeThread.workingDir,
    projectDir: activeThread.projectDir,
    sessionId: activeThread.sessionId,
    remoteHostId: activeThread.remoteHostId,
  };

  const renderTrailingTurnCards = (key: string, includeStartedTasks: boolean) => {
    const tasks = includeStartedTasks ? startedTasksByKey.get(key) : undefined;
    const generatedFiles = generatedFilesByKey?.get(key);
    const changeSets = turnChangeSetsByKey?.get(key);
    if (!tasks && !generatedFiles?.length && !changeSets?.length) return null;
    return (
      <>
        {tasks && <StartedTaskLinks tasks={tasks} executorId={activeThread.executorId} />}
        {generatedFiles && generatedFiles.length > 0 && (
          <GeneratedFilesCard
            files={generatedFiles}
            mediaContext={threadMediaContext}
            onOpenFile={onOpenFile}
          />
        )}
        {changeSets &&
          turnChanges &&
          changeSets.map((changeSet) => (
            <TurnChangesCard
              key={changeSet.id}
              summary={changeSet}
              detail={turnChanges.detailsById[changeSet.id]}
              loadingDetail={Boolean(turnChanges.loadingDetailById[changeSet.id])}
              detailError={turnChanges.detailErrorById[changeSet.id]}
              mediaContext={threadMediaContext}
              onLoadDetail={turnChanges.loadDetail}
              onOpenFile={onOpenFile}
              busy={inTurn}
              onApplyAction={activeThread.remoteHostId ? undefined : turnChanges.applyAction}
            />
          ))}
      </>
    );
  };

  const renderUnsentRow = (row: UnsentTimelineRow) => {
    const { entry, failed } = row;
    const clientId = entry.item.clientId;
    const pending = unsentActions[activeThread.id] ?? null;
    const busy =
      !failed && pending?.clientId === clientId && pending.generation === entry.generation;
    const hostSavingRetry = Boolean(
      inputProjection?.queueInteractionLocks?.some((lock) => lock.startsWith('unsent-retry:')),
    );
    const hostBlocked =
      !hasMutateUnsentHandler || !activeThread.executorOnline || pending !== null || hostSavingRetry;
    const retryBlocked = inputBlocked || aborting || switchingModel || switchingPermission;
    const mutate = (action: UnsentInputMutation['action']) =>
      void onMutateUnsent({ action, clientId, generation: entry.generation });
    return (
      <div
        key={row.key}
        className={`nara-unsent-row ${busy ? 'is-busy' : ''}`}
        data-unsent-client-id={clientId}
        aria-busy={busy || undefined}
      >
        {failed ? (
          <OutboxMarker
            state="failed"
            reason={
              failed.held
                ? t('outbox.held')
                : failed.reason === ATTACHMENT_LOST
                  ? t('outbox.attachmentLost')
                  : localizeCodedError(failed.reason, t, { locale })
            }
            onRetry={() => outbox.resend(failed)}
            onEdit={() => outbox.edit(failed)}
            onDelete={() => outbox.discard(failed)}
          />
        ) : (
          <OutboxMarker
            state="failed"
            busy={busy}
            retryDisabled={hostBlocked || retryBlocked}
            editDisabled={hostBlocked || inputBlocked || withdrawingEdit}
            deleteDisabled={hostBlocked}
            onRetry={() => mutate('retry')}
            onEdit={entry.item.nonEditable ? undefined : () => void onEditUnsent(entry)}
            onDelete={() => mutate('delete')}
          />
        )}
        {renderTranscriptItem(row.item, Number.NaN, false)}
      </div>
    );
  };

  const renderWorkChild = (child: WorkFoldChild, liveTail: boolean, reveal?: WorkReveal) =>
    renderTranscriptItem(child.item, child.index, true, liveTail, reveal);

  const renderRunningWorkChild = (child: WorkFoldChild) =>
    renderTranscriptItem(child.item, child.index, true, false, undefined, true);

  const renderWorkMedia = (media: readonly TranscriptToolMedia[], cacheScope: string) => (
    <FilteredWorkMediaStrip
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
      onPreviewFile={onOpenFile}
    />
  );

  const workChildKey = (child: WorkFoldChild) => stableRowKeyForItem(child.item);

  const renderTimelineRow = (row: TimelineRow) =>
    row.kind === 'unsent' ? (
      renderUnsentRow(row)
    ) : row.kind === 'work' ? (
      <Fragment key={row.key}>
        <FilteredTurnFold
          row={row}
          expanded={expandedWorkKeys.has(row.key)}
          onToggle={onToggleWorkFold}
          visible={isChatTabActive}
          scope={workScope}
          renderChild={renderWorkChild}
          renderRunningChild={renderRunningWorkChild}
          renderMedia={renderWorkMedia}
          childKeyOf={workChildKey}
        />
        {renderTrailingTurnCards(row.key, true)}
      </Fragment>
    ) : row.item.kind === 'assistant' ? (
      <Fragment key={stableRowKeyForItem(row.item)}>
        {renderTranscriptItem(row.item, row.index, false)}
        {renderTrailingTurnCards(row.item.key, false)}
      </Fragment>
    ) : (
      <Fragment key={row.item.key}>
        {renderTranscriptItem(row.item, row.index, false)}
        {renderTrailingTurnCards(row.item.key, true)}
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
        <GhostCardRegistryProvider scopeKey={`${activeThread.id}:${accountScope ?? ''}`}>
          <RichAnswerHostProvider value={answerHost}>
            <MarkdownResizedContext.Provider value={onReplyResized}>
              <RouteDeviceNameContext.Provider value={routeDeviceName}>
              <RouteProviderNameContext.Provider value={routeProviderName}>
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
                    className={`nara-pending-send-row ${
                      entry.acked ? 'is-acked' : `nara-unsent-row ${entry.inFlight ? '' : 'is-waiting'}`
                    }`}
                    data-pending-client-id={entry.clientId}
                    aria-busy={(!entry.acked && entry.inFlight) || undefined}
                  >
                    {entry.entry && (
                      <PendingSendMarker entry={entry.entry} inFlight={entry.inFlight} outbox={outbox} reason={offlineReason} />
                    )}
                    {renderTranscriptItem(entry.userItem, Number.NaN, false)}
                  </div>
                ))}

                {trailingTurnRow === 'retrying' ? (
                  <div role="status">
                    <div
                      className="nara-turn-pulse is-retrying"
                      title={recoveryLabel ?? undefined}
                    >
                      <RefreshCw size={11} className="nara-turn-pulse-icon" aria-hidden="true" />
                      <span className="nara-turn-pulse-label">{recoveryLabel}</span>
                    </div>
                    {providerGuidance && <p className="nara-turn-guidance">{providerGuidance}</p>}
                  </div>
                ) : trailingTurnRow === 'waiting' && waitingLabel ? (
                  <div
                    className="nara-turn-pulse is-waiting"
                    role="status"
                    title={waitingLabel}
                  >
                    <span className="nara-turn-pulse-dot" aria-hidden="true" />
                    <span className="nara-turn-pulse-label">{waitingLabel}</span>
                  </div>
                ) : (
                  trailingTurnRow === 'pulse' && (
                    <div className="nara-turn-pulse" aria-label={t('thread.runningLabel')}>
                      <span className="nara-turn-pulse-dot" />
                    </div>
                  )
                )}
              </div>
              </RouteProviderNameContext.Provider>
              </RouteDeviceNameContext.Provider>
            </MarkdownResizedContext.Provider>
          </RichAnswerHostProvider>
        </GhostCardRegistryProvider>
      </div>

      {showScrollToBottom && (
        <button
          type="button"
          className="nara-scroll-bottom-btn"
          onClick={() => onScrollToBottom('smooth')}
          title={unseenLabel}
          aria-label={unseenLabel}
        >
          <ArrowDown size={15} />
          {unseen > 0 && (
            <span key={unseen} className="nara-scroll-bottom-count nara-m-pop">
              {unseen > 99 ? '99+' : unseen}
            </span>
          )}
        </button>
      )}
      {overlay}
    </div>
  );
}
