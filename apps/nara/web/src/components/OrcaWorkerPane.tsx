import { useEffect, useMemo, useState, useRef, type MutableRefObject, type ReactNode } from 'react';
import { ChevronRight, Pencil, WifiOff } from 'lucide-react';
import type { OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import type { ComposerSendMode, ShortcutBindings } from '../shortcuts';
import { formatThreadDisplayTitle, useI18n } from '../i18n';
import {
  getOrcaWorkerRouteIds,
  messageSenderAnchor,
  resolveMessageSenderHome,
  resolveMessageSenderTarget,
} from '../orca';
import { formatOrcaWorkerName } from '../orcaWorkerName';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import type { WebPluginAuthIdentity } from '../net/pluginOauthClient';
import type { ReadReceiptGate } from '../readReceipt';
import { THREAD_CHAT_TAB_ID } from '../threadTabs';
import type { StatusTab, ThreadUrlAnchorContext } from '../router';
import type { RunnerDevice, UnifiedThread } from '../types';
import { useWorkerThreadSession } from '../useWorkerThreadSession';
import { ActionModal } from './ActionModal';
import { Spinner } from './Spinner';
import { ThreadCrystal } from './ThreadCrystal';
import type { ThreadRightSidebarController } from './ThreadRightSidebar';
import { ThreadView } from './ThreadView';
import {
  ORCA_WORKER_ARCHIVE_REFUSAL_KEYS,
  readOrcaWorkerArchiveRefusal,
} from '../orcaWorkerArchive';

function OrcaConfirmDialog({
  title,
  description,
  cancelLabel,
  confirmLabel,
  busy,
  onClose,
  onConfirm,
}: {
  title: string;
  description: string;
  cancelLabel: string;
  confirmLabel: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  return (
    <ActionModal
      title={title}
      ariaLabel={title}
      className="nara-orca-confirm-modal"
      onClose={onClose}
      closeDisabled={busy}
      closeOnBackdrop
      initialFocusRef={cancelBtnRef}
      footer={
        <>
          <button
            ref={cancelBtnRef}
            type="button"
            className="nara-btn-secondary"
            onClick={onClose}
            disabled={busy}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className="nara-btn-danger"
            onClick={onConfirm}
            disabled={busy}
          >
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="nara-action-modal-desc">{description}</p>
    </ActionModal>
  );
}

/** Asks before ending a Lead's collaboration, which archives every Worker on its team. */
export function OrcaEndCollabConfirm({
  leadThreadId,
  onClose,
  onDisableTeam,
  onToast,
}: {
  leadThreadId: string;
  onClose: () => void;
  onDisableTeam: (leadThreadId: string) => Promise<void>;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onDisableTeam(leadThreadId);
      onClose();
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err), 'error');
      setBusy(false);
    }
  };
  return (
    <OrcaConfirmDialog
      title={t('orca.action.stopConfirmTitle')}
      description={t('orca.action.stopConfirmDesc')}
      cancelLabel={t('common.cancel')}
      confirmLabel={t('orca.action.stop')}
      busy={busy}
      onClose={onClose}
      onConfirm={() => void confirm()}
    />
  );
}

/**
 * A Worker's conversation, shown in place of its Lead's while the route names that Worker.
 * It has the thread header of any conversation, led by the way back to the Lead.
 */
export function OrcaWorkerPane({
  accountScope,
  authIdentity,
  leadThread,
  worker,
  workerThread,
  teamThreads,
  pending,
  threadById,
  runners,
  controllerOnline,
  legacyTransportConfirmed = false,
  dismissedAgentNetDevices,
  onDismissAgentNetPrompt,
  isMobile,
  covered,
  chatCovered,
  sendMode,
  shortcuts,
  shortcutBindings,
  leadingControl,
  rightSidebar,
  onBackToLead,
  onOpenMessageSender,
  onOpenEditWorker,
  onArchiveWorker,
  onOpenDeviceStatus,
  onToast,
  readReceiptGateRef,
  onStaleReceipt,
}: {
  accountScope: string;
  authIdentity?: WebPluginAuthIdentity | null;
  leadThread: UnifiedThread;
  /** The roster record behind `workerThread`; absent while the Lead's device cannot be asked. */
  worker: OrcaTeamWorker | null;
  /** Null until the route's Worker is found on the team. */
  workerThread: UnifiedThread | null;
  teamThreads: readonly UnifiedThread[];
  /** Why `workerThread` is still null: the team is on its way, could not be fetched, or cannot be asked. */
  pending: 'loading' | 'unavailable' | 'offline';
  threadById: ReadonlyMap<string, UnifiedThread>;
  runners: readonly RunnerDevice[];
  controllerOnline: boolean;
  legacyTransportConfirmed?: boolean;
  dismissedAgentNetDevices?: ReadonlySet<string>;
  onDismissAgentNetPrompt?: (deviceId: string) => void;
  isMobile: boolean;
  covered: boolean;
  chatCovered?: boolean;
  sendMode: ComposerSendMode;
  shortcuts: {
    sendMessage: string;
    closeTab: string;
  };
  shortcutBindings?: ShortcutBindings;
  leadingControl?: ReactNode;
  rightSidebar?: ThreadRightSidebarController;
  onBackToLead: (hash?: string) => void;
  onOpenMessageSender?: (thread: UnifiedThread, sender: MessageSender) => void;
  onOpenEditWorker: (worker: OrcaTeamWorker) => void;
  onArchiveWorker: (leadThreadId: string, worker: OrcaTeamWorker) => Promise<void>;
  onOpenDeviceStatus?: (tab: StatusTab) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
  readReceiptGateRef?: MutableRefObject<ReadReceiptGate>;
  onStaleReceipt?: (executorId: string) => void;
}) {
  const { t } = useI18n();
  const [confirmArchiveWorker, setConfirmArchiveWorker] = useState<OrcaTeamWorker | null>(null);
  const [mutating, setMutating] = useState(false);

  // A confirmation belongs to the Worker it was opened for.
  useEffect(() => {
    setConfirmArchiveWorker(null);
  }, [leadThread.id, worker?.workerId]);

  const workerUrlAnchorContext = useMemo<ThreadUrlAnchorContext | undefined>(() => {
    if (!workerThread) return undefined;
    const workerRouteIds = worker
      ? Array.from(new Set([...getOrcaWorkerRouteIds(worker), workerThread.sessionId]))
      : [workerThread.sessionId];
    return {
      leadThreadId: leadThread.id,
      workerRouteIds,
    };
  }, [leadThread.id, worker, workerThread]);

  const workerChatCovered = (chatCovered ?? covered) || Boolean(confirmArchiveWorker);
  const workerSession = useWorkerThreadSession({
    workerThread,
    enabled: Boolean(workerThread),
    controllerOnline,
    covered: workerChatCovered,
    readReceiptGateRef,
    onStaleReceipt,
    onToast,
  });

  const handleConfirmArchive = async () => {
    if (!confirmArchiveWorker || mutating) return;
    const targetLeadId = leadThread.id;
    const targetWorker = confirmArchiveWorker;
    setMutating(true);
    try {
      await onArchiveWorker(targetLeadId, targetWorker);
      setConfirmArchiveWorker(null);
    } catch (err) {
      onToast?.(t(ORCA_WORKER_ARCHIVE_REFUSAL_KEYS[readOrcaWorkerArchiveRefusal(err)]), 'error');
    } finally {
      setMutating(false);
    }
  };

  const workerName = workerThread ? formatOrcaWorkerName(workerThread, teamThreads, t) : '';
  const leadTitle = formatThreadDisplayTitle(leadThread.title, t);
  const canManage = Boolean(worker && leadThread.executorOnline && controllerOnline);
  // The drawer's tree is the way around on a phone; the header there has no room for a second title.
  const header = isMobile ? (
    leadingControl
  ) : (
    <>
      {leadingControl}
      <button
        type="button"
        className="nara-orca-crumb"
        onClick={() => onBackToLead()}
        title={leadTitle}
        aria-label={leadTitle}
      >
        <ThreadCrystal size={14} />
        <span className="nara-orca-crumb-title">{leadTitle}</span>
      </button>
      <ChevronRight size={12} className="nara-orca-crumb-sep" aria-hidden="true" />
    </>
  );

  return (
    <section className="nara-orca-worker-pane" aria-label={t('orca.panel.title')}>
      {!workerThread ? (
        <>
          <header className={isMobile ? 'nara-mobile-topbar' : 'nara-tabbar'}>
            <div className={isMobile ? 'nara-mobile-topbar-left' : 'nara-tabbar-leading'}>{header}</div>
          </header>
          <div className="nara-orca-empty" role="status">
            {pending === 'loading' ? (
              <>
                <Spinner size={15} />
                <span>{t('orca.panel.loading')}</span>
              </>
            ) : (
              <>
                <WifiOff size={15} aria-hidden="true" />
                <span>
                  {t(pending === 'offline' ? 'orca.panel.workerOffline' : 'orca.panel.workerUnavailable')}
                </span>
              </>
            )}
          </div>
        </>
      ) : (
        <ThreadView
          key={workerThread.id}
          accountScope={accountScope}
          authIdentity={authIdentity}
          embedded={true}
          urlAnchorContext={workerUrlAnchorContext}
          featureTabs={[]}
          activeTabId={THREAD_CHAT_TAB_ID}
          activeThread={workerSession.workerThread ?? workerThread}
          messages={workerSession.messages}
          streaming={workerSession.streaming}
          pendingInteractions={workerSession.pendingInteractions}
          pendingInteractionsKnown={workerSession.pendingInteractionsKnown}
          inputProjection={workerSession.inputProjection}
          modelSwitchIntent={workerSession.modelSwitchIntent}
          inTurn={workerSession.inTurn}
          modelRetry={workerSession.modelRetry}
          backgroundToolWait={workerSession.backgroundToolWait}
          telemetrySource={workerSession.telemetrySource}
          sessionUsage={workerSession.sessionUsage}
          awaitingTurnStart={workerSession.awaitingTurnStart}
          loadingMessages={workerSession.loadingMessages}
          hasMoreOlder={workerSession.hasMoreOlder}
          loadingOlder={workerSession.loadingOlder}
          canLoadOlderRemote={controllerOnline && workerThread.executorOnline}
          onLoadOlder={workerSession.onLoadOlder}
          onLoadWorkDetails={workerSession.onLoadWorkDetails}
          workDetailsInvalidationRev={workerSession.workDetailsInvalidationRev}
          onTrimToRecentWindow={workerSession.onTrimToRecentWindow}
          onRegisterScrollAnchorCapture={workerSession.onRegisterScrollAnchorCapture}
          shortcuts={shortcuts}
          shortcutBindings={shortcutBindings}
          sendMode={sendMode}
          isMobile={isMobile}
          covered={covered}
          chatHidden={workerChatCovered}
          headerTitle={workerName}
          leadingControl={header}
          rightSidebar={rightSidebar}
          headerExtraAction={
            canManage && worker ? (
              <button
                type="button"
                className={`nara-icon-btn ${isMobile ? 'nara-mobile-icon-btn' : ''}`}
                onClick={() => onOpenEditWorker(worker)}
                title={t('orca.action.editWorker')}
                aria-label={t('orca.action.editWorker')}
              >
                <Pencil size={isMobile ? 16 : 14} />
              </button>
            ) : undefined
          }
          executorDevice={runners.find((r) => r.deviceId === workerThread.executorId) ?? null}
          knownDevices={runners}
          legacyTransportConfirmed={legacyTransportConfirmed}
          agentNetPromptDismissed={dismissedAgentNetDevices?.has(workerThread.executorId) ?? false}
          onDismissAgentNetPrompt={onDismissAgentNetPrompt}
          onOpenDeviceStatus={onOpenDeviceStatus}
          onSelectTab={() => undefined}
          onCloseTab={() => undefined}
          onSwitchModel={workerSession.onSwitchModel}
          onSend={workerSession.onSend}
          onAbort={workerSession.onAbort}
          onResumeQueue={workerSession.onResumeQueue}
          onRetryInputError={workerSession.onRetryInputError}
          onClearInputError={workerSession.onClearInputError}
          onCancelAutoContinue={workerSession.onCancelAutoContinue}
          onRemoveQueuedInput={workerSession.onRemoveQueuedInput}
          onMoveQueuedInput={workerSession.onMoveQueuedInput}
          onMutateUnsentInput={workerSession.onMutateUnsentInput}
          onWithdrawQueuedInput={workerSession.onWithdrawQueuedInput}
          onGetQueuedInputReceipt={workerSession.onGetQueuedInputReceipt}
          onSetQueuedInputEditLock={workerSession.onSetQueuedInputEditLock}
          onSteerQueuedInput={workerSession.onSteerQueuedInput}
          // A Worker leaves the team through its Lead, which asks first.
          onArchiveToggle={async () => {
            if (canManage && worker) setConfirmArchiveWorker(worker);
          }}
          archiveDisabled={!canManage}
          onResolveInteraction={workerSession.onResolveInteraction}
          // The Lead is the conversation this one is shown in place of.
          onOpenMessageSender={(thread, sender) =>
            sender.kind === 'lead' ? onBackToLead(messageSenderAnchor(sender)) : onOpenMessageSender?.(thread, sender)
          }
          // Files the Lead names live on the Lead's device, which a Worker's may not be.
          resolveMessageSenderHome={(thread, sender) =>
            sender.kind === 'lead'
              ? leadThread
              : resolveMessageSenderHome(
                  thread,
                  resolveMessageSenderTarget(thread, sender, []),
                  (threadId) => threadById.get(threadId),
                )
          }
          onToast={onToast}
        />
      )}

      {confirmArchiveWorker && (
        <OrcaConfirmDialog
          title={t('orca.action.archiveConfirmTitle', { name: workerName })}
          description={t('orca.action.archiveConfirmDesc')}
          cancelLabel={t('common.cancel')}
          confirmLabel={t('orca.action.archiveWorker')}
          busy={mutating}
          onClose={() => setConfirmArchiveWorker(null)}
          onConfirm={() => void handleConfirmArchive()}
        />
      )}
    </section>
  );
}
