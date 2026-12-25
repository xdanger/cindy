import { useContext, type Dispatch, type SetStateAction } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  CornerDownRight,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import { resolveWorkdirBlockedClientId } from '../../codedError';
import { useI18n } from '../../i18n';
import { otherMemberName } from '../../sharedAuthor';
import { ViewerAccountContext } from '../../viewerAccount';
import type { PendingSend } from '../../pendingSends';
import { syncTruncatedTitle, type QueueMoveDirection } from '../../queueMove';
import type { resolveQueuePauseState } from '../../queuePauseState';
import type { QueuedInputItem, ThreadInputProjection } from '../../types';
import { senderName } from '../AgentMessage';
import { Spinner } from '../Spinner';
import { formatErrorMessage, type OpenQueueMenuState } from './types';
import { PendingSendMarker } from './PendingSendMarker';
import { queueMoveLimit, type QueueHoldControl } from './useQueueHold';
import type { useQueuedItemEditor } from './useQueuedItemEditor';
import type { OutboxActions } from './useThreadOutbox';

type QueuePauseState = ReturnType<typeof resolveQueuePauseState>;

export interface QueueMoveController {
  available: boolean;
  pending: { clientId: string; direction: QueueMoveDirection } | null;
  move: (
    clientId: string,
    anchorId: string,
    direction: QueueMoveDirection,
    restoreFocus: boolean,
  ) => Promise<void>;
}

export interface ThreadQueuedInputsStripProps {
  inputProjection: ThreadInputProjection;
  queuedPendingSends: readonly PendingSend[];
  outbox: OutboxActions;
  offlineReason: string;
  queuePause: QueuePauseState;
  isStreaming: boolean;
  acceptsInput: boolean;
  executorOnline: boolean;
  withdrawingEditClientId: string | null;
  removingClientId: string | null;
  steeringClientId: string | null;
  hasUploadingAttachments: boolean;
  hasFailedAttachments: boolean;
  canWithdrawQueuedInput: boolean;
  canSteerQueuedInput: boolean;
  canRemoveQueuedInput: boolean;
  useQueueDropdownMenu: boolean;
  openQueueMenu: OpenQueueMenuState | null;
  setOpenQueueMenu: Dispatch<SetStateAction<OpenQueueMenuState | null>>;
  queueMove: QueueMoveController;
  queueHold: QueueHoldControl;
  onResumeQueue?: () => Promise<void>;
  onEditQueuedItem: (item: QueuedInputItem) => Promise<void>;
  onSteerQueuedItem: (item: QueuedInputItem) => Promise<void>;
  onRemoveQueuedItem: (item: QueuedInputItem) => Promise<void>;
  setSendError: Dispatch<SetStateAction<string | null>>;
}

export function ThreadQueuedInputsStrip({
  inputProjection,
  queuedPendingSends,
  outbox,
  offlineReason,
  queuePause,
  isStreaming,
  acceptsInput,
  executorOnline,
  withdrawingEditClientId,
  removingClientId,
  steeringClientId,
  hasUploadingAttachments,
  hasFailedAttachments,
  canWithdrawQueuedInput,
  canSteerQueuedInput,
  canRemoveQueuedInput,
  useQueueDropdownMenu,
  openQueueMenu,
  setOpenQueueMenu,
  queueMove,
  queueHold,
  onResumeQueue,
  onEditQueuedItem,
  onSteerQueuedItem,
  onRemoveQueuedItem,
  setSendError,
}: ThreadQueuedInputsStripProps) {
  const { t, tp } = useI18n();
  const viewerAccountId = useContext(ViewerAccountContext);
  const visibleQueue = inputProjection.pendingQueue;
  const queueCount = visibleQueue.length + queuedPendingSends.length;
  if (queueCount === 0 && !queuePause.showPausedStrip) return null;
  const moveLimit = queueMoveLimit(inputProjection);
  const blockedClientId = resolveWorkdirBlockedClientId(inputProjection);
  const waitingCount = blockedClientId ? queueCount - 1 : queueCount;
  return (
    <div
      className={`nara-input-queue-strip ${queuePause.showPausedStrip ? 'is-paused' : ''}`}
      data-waiting={isStreaming && !queuePause.paused && !blockedClientId ? '' : undefined}
    >
      <div className="nara-input-queue-header">
        <span className="nara-input-queue-label">
          {queuePause.showPausedStrip
            ? t('thread.queuePaused')
            : waitingCount > 0
              ? t('thread.queueCount', { count: waitingCount })
              : t('thread.unsentLabel')}
        </span>
        {queuePause.showPausedStrip && onResumeQueue && acceptsInput && (
          <button
            type="button"
            className="nara-input-icon-btn"
            title={t('thread.queueResume')}
            aria-label={t('thread.queueResume')}
            disabled={queuePause.rowsLocked}
            onClick={() =>
              void onResumeQueue().catch((err) => setSendError(formatErrorMessage(err)))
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
            const isOperatingThis = isSteeringThis || isWithdrawingThis || isRemovingThis;
            const isBusyThis = isOperatingThis || isEditLockedElsewhere;
            const canEditItem = !item.synthetic && !item.nonEditable && canWithdrawQueuedInput;
            const canSteerItem = !item.synthetic && !item.nonSteerable && canSteerQueuedInput;
            const canInlineRemoveEditable =
              !item.synthetic && !item.nonEditable && canRemoveQueuedInput;
            const canMoveItem =
              queueMove.available && !item.synthetic && index < moveLimit && moveLimit > 1;
            const moveBlocked =
              queuePause.rowsLocked ||
              isBusyThis ||
              queueMove.pending !== null ||
              withdrawingEditClientId !== null ||
              removingClientId !== null ||
              steeringClientId !== null;
            const canHoldItem = queueHold.available && !item.synthetic;
            const holdLabel = t(item.held ? 'composerMode.release' : 'composerMode.hold');
            const canAct =
              acceptsInput &&
              (canHoldItem || canEditItem || canSteerItem || canInlineRemoveEditable || canMoveItem);
            const steerDisabled =
              !canSteerItem ||
              item.held === true ||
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
              withdrawingEditClientId !== null ||
              removingClientId !== null ||
              steeringClientId !== null ||
              hasUploadingAttachments ||
              hasFailedAttachments;
            const removeDisabled =
              queuePause.rowsLocked ||
              isOperatingThis ||
              withdrawingEditClientId !== null ||
              removingClientId !== null ||
              steeringClientId !== null;
            const memberName = item.sender
              ? senderName(item.sender, t)
              : item.automation
                ? (item.automation.name ?? t('automations.thread.originLabel'))
                : otherMemberName(item.sharedAuthor, viewerAccountId);
            const isMenuOpen = openQueueMenu?.clientId === item.clientId;
            const displayText = item.synthetic
              ? t('thread.queueAutoContinue')
              : (item.slashCommandRanges?.length
                  ? projectSlashCommandsInText(item.text, item.slashCommandRanges)
                  : item.text) ||
                (item.filesCount
                  ? tp(
                      item.filesCount,
                      'thread.queueAttachmentCountOne',
                      'thread.queueAttachmentCount',
                    )
                  : '');

            return (
              <div
                key={item.clientId}
                role="listitem"
                className={`nara-input-queue-item ${isBusyThis ? 'is-busy' : ''} ${isMenuOpen ? 'is-menu-open' : ''} ${item.held ? 'is-held' : ''}`}
              >
                <div className="nara-input-queue-item-body">
                  {item.held && (
                    <Pause
                      size={10}
                      fill="currentColor"
                      className="nara-queue-held-mark"
                      role="img"
                      aria-label={t('composerMode.held')}
                    />
                  )}
                  {item.clientId === blockedClientId && (
                    <span className="nara-queue-blocked-mark" title={t('thread.unsentLabel')}>
                      <AlertCircle size={12} role="img" aria-label={t('thread.unsentLabel')} />
                    </span>
                  )}
                  {memberName && (
                    <span className="nara-input-queue-item-member" title={memberName}>
                      {memberName}
                    </span>
                  )}
                  {item.reportFailed && (
                    <TriangleAlert
                      size={12}
                      strokeWidth={1.9}
                      className="nara-queue-report-failed-mark"
                      role="img"
                      aria-label={t('message.sender.autoFailed')}
                    />
                  )}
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
                {(item.synthetic || item.nonEditable) && canRemoveQueuedInput && executorOnline && (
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
                    onClick={() => void onRemoveQueuedItem(item)}
                  >
                    {isRemovingThis ? <Spinner size={11} /> : <X size={12} />}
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
                      disabled={
                        queuePause.rowsLocked ||
                        isOperatingThis ||
                        (isEditLockedElsewhere && !canInlineRemoveEditable)
                      }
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
                      {isOperatingThis ? <Spinner size={12} /> : <ChevronDown size={13} />}
                    </button>
                  ) : (
                    <div className="nara-queue-item-actions">
                      {canMoveItem &&
                        (['up', 'down'] as const).map((direction) => {
                          const atEdge = direction === 'up' ? index === 0 : index === moveLimit - 1;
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
                                const anchor =
                                  visibleQueue[direction === 'up' ? index - 1 : index + 1];
                                if (anchor) {
                                  void queueMove.move(item.clientId, anchor.clientId, direction, true);
                                }
                              }}
                            >
                              {direction === 'up' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
                            </button>
                          );
                        })}
                      {canHoldItem && (
                        <button
                          type="button"
                          className={`nara-queue-action-btn ${queueHold.pendingId === item.clientId ? 'is-pending' : ''}`}
                          disabled={
                            queueHold.pendingId !== null || queuePause.rowsLocked || isBusyThis
                          }
                          onClick={() => queueHold.toggle(item)}
                          data-tooltip={holdLabel}
                          aria-label={holdLabel}
                        >
                          {item.held ? <Play size={12} /> : <Pause size={12} />}
                        </button>
                      )}
                      {canEditItem && (
                        <button
                          type="button"
                          className="nara-queue-action-btn"
                          disabled={editDisabled}
                          onClick={() => void onEditQueuedItem(item)}
                          data-tooltip={t('thread.queueEdit')}
                          aria-label={t('thread.queueEdit')}
                        >
                          {isWithdrawingThis ? <Spinner size={11} /> : <Pencil size={12} />}
                        </button>
                      )}
                      {canSteerItem && (
                        <button
                          type="button"
                          className="nara-queue-action-btn is-steer"
                          disabled={steerDisabled}
                          onClick={() => void onSteerQueuedItem(item)}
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
                          {isSteeringThis ? <Spinner size={11} /> : <CornerDownRight size={12} />}
                        </button>
                      )}
                      {canInlineRemoveEditable && (
                        <button
                          type="button"
                          className="nara-input-icon-btn"
                          disabled={removeDisabled}
                          onClick={() => void onRemoveQueuedItem(item)}
                          data-tooltip={t('thread.queueEditRemove')}
                          aria-label={t('thread.queueEditRemove')}
                        >
                          {isRemovingThis ? <Spinner size={11} /> : <Trash2 size={12} />}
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
                ? tp(
                    entry.item.filesCount,
                    'thread.queueAttachmentCountOne',
                    'thread.queueAttachmentCount',
                  )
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
                {entry.entry && (
                  <PendingSendMarker entry={entry.entry} inFlight={entry.inFlight} outbox={outbox} reason={offlineReason} />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface ThreadQueueItemMenuProps {
  openQueueMenu: OpenQueueMenuState;
  queueEditor: ReturnType<typeof useQueuedItemEditor>;
  inputProjection: ThreadInputProjection | null;
  queuePause: QueuePauseState;
  queueMove: QueueMoveController;
  queueHold: QueueHoldControl;
  withdrawingEditClientId: string | null;
  hasUploadingAttachments: boolean;
  hasFailedAttachments: boolean;
  canWithdrawQueuedInput: boolean;
  canSteerQueuedInput: boolean;
  canRemoveQueuedInput: boolean;
}

export function ThreadQueueItemMenu({
  openQueueMenu,
  queueEditor,
  inputProjection,
  queuePause,
  queueMove,
  queueHold,
  withdrawingEditClientId,
  hasUploadingAttachments,
  hasFailedAttachments,
  canWithdrawQueuedInput,
  canSteerQueuedInput,
  canRemoveQueuedInput,
}: ThreadQueueItemMenuProps) {
  const {
    setOpenQueueMenu,
    queueMenuRef,
    removingClientId,
    steeringClientId,
    handleEditQueuedItem: onEditQueuedItem,
    handleSteerQueuedItem: onSteerQueuedItem,
    handleRemoveQueuedItem: onRemoveQueuedItem,
  } = queueEditor;
  const { t } = useI18n();
  const menuItem = inputProjection?.pendingQueue.find(
    (entry) => entry.clientId === openQueueMenu.clientId,
  );
  if (!menuItem || menuItem.synthetic) return null;
  const canEditItem = !menuItem.nonEditable && canWithdrawQueuedInput;
  const canSteerItem = !menuItem.nonSteerable && canSteerQueuedInput;
  const canRemoveItem = !menuItem.nonEditable && canRemoveQueuedInput;
  const menuQueue = inputProjection?.pendingQueue ?? [];
  const menuIndex = menuQueue.indexOf(menuItem);
  const menuMoveLimit = inputProjection ? queueMoveLimit(inputProjection) : 0;
  const canMoveItem = queueMove.available && menuIndex >= 0 && menuIndex < menuMoveLimit;
  const canMoveUp = canMoveItem && menuIndex > 0;
  const canMoveDown = canMoveItem && menuIndex < menuMoveLimit - 1;
  const isEditLocked = Boolean(inputProjection?.queueEditLocks?.includes(menuItem.clientId));
  const isSteeringItem = Boolean(
    inputProjection?.steeringQueueClientIds?.includes(menuItem.clientId),
  );
  const moveDisabled =
    queuePause.rowsLocked ||
    isEditLocked ||
    isSteeringItem ||
    queueMove.pending !== null ||
    steeringClientId !== null ||
    withdrawingEditClientId !== null ||
    removingClientId !== null;
  const canHoldItem = queueHold.available;
  if (
    !canEditItem &&
    !canSteerItem &&
    !canRemoveItem &&
    !canMoveUp &&
    !canMoveDown &&
    !canHoldItem
  ) {
    return null;
  }
  const steerDisabled =
    !canSteerItem ||
    menuItem.held === true ||
    Boolean(inputProjection?.steerUnsupported) ||
    queuePause.executionPaused ||
    queuePause.rowsLocked ||
    isEditLocked ||
    isSteeringItem ||
    steeringClientId !== null ||
    withdrawingEditClientId !== null ||
    removingClientId !== null;
  const editDisabled =
    !canEditItem ||
    queuePause.rowsLocked ||
    isEditLocked ||
    isSteeringItem ||
    withdrawingEditClientId !== null ||
    removingClientId !== null ||
    steeringClientId !== null ||
    hasUploadingAttachments ||
    hasFailedAttachments;
  const removeDisabled =
    !canRemoveItem ||
    queuePause.rowsLocked ||
    isSteeringItem ||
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
          onClick={() => void onEditQueuedItem(menuItem)}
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
          onClick={() => void onSteerQueuedItem(menuItem)}
        >
          <CornerDownRight size={13} />
          <span>{t('thread.queueSteer')}</span>
        </button>
      )}
      {canHoldItem && (
        <button
          type="button"
          role="menuitem"
          className="nara-queue-menu-item"
          disabled={
            queueHold.pendingId !== null || queuePause.rowsLocked || isEditLocked || isSteeringItem
          }
          onClick={() => {
            setOpenQueueMenu(null);
            queueHold.toggle(menuItem);
          }}
        >
          {menuItem.held ? <Play size={13} /> : <Pause size={13} />}
          <span>{t(menuItem.held ? 'composerMode.release' : 'composerMode.hold')}</span>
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
          onClick={() => void onRemoveQueuedItem(menuItem)}
        >
          <Trash2 size={13} />
          <span>{t('thread.queueEditRemove')}</span>
        </button>
      )}
    </div>
  );
}
