import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Cpu,
  EllipsisVertical,
  Loader2,
  PanelRightClose,
  Pencil,
  Plus,
  Sparkles,
  Terminal,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import {
  orcaWorkerSlotState,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
} from '@cindy/maker-shared/orca-team';
import type { ComposerSendMode } from '../shortcuts';
import { useI18n } from '../i18n';
import {
  buildSyntheticWorkerThread,
  formatOrcaWorkerPillLabel,
  getOrcaWorkerRouteIds,
  resolveMessageSenderHome,
  resolveMessageSenderTarget,
  resolveWorkerThreadKey,
} from '../orca';
import type { TranscriptMessageSender } from '../messageSender';
import { THREAD_CHAT_TAB_ID } from '../threadTabs';
import type { ThreadUrlAnchorContext } from '../router';
import type { RunnerDevice, UnifiedThread } from '../types';
import { useWorkerThreadSession } from '../useWorkerThreadSession';
import { useModalFocusScope } from './ThreadActionModals';
import { ThreadView } from './ThreadView';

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
  const modalRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  useModalFocusScope(
    modalRef,
    () => {
      if (!busy) onClose();
    },
    cancelBtnRef,
  );
  return (
    <div
      className="nara-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="nara-action-modal nara-orca-confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="nara-action-modal-head">
          <h3 className="nara-action-modal-title">{title}</h3>
        </div>
        <div className="nara-action-modal-body">
          <p className="nara-action-modal-desc">{description}</p>
        </div>
        <div className="nara-action-modal-footer">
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
        </div>
      </div>
    </div>
  );
}

function WorkerAgentGlyph({ worker, running }: { worker: OrcaTeamWorker; running: boolean }) {
  if (running) {
    return (
      <span className="nara-spin nara-orca-pill-glyph running" aria-hidden="true">
        <Loader2 size={12} />
      </span>
    );
  }
  if (worker.agentKind === 'codex') {
    return <Sparkles size={12} className="nara-orca-pill-glyph" aria-hidden="true" />;
  }
  if (worker.agentKind === 'pi') {
    return <Terminal size={12} className="nara-orca-pill-glyph" aria-hidden="true" />;
  }
  return <Cpu size={12} className="nara-orca-pill-glyph" aria-hidden="true" />;
}

export function OrcaCollabPanel({
  accountScope,
  leadThread,
  workers,
  loadingWorkers,
  settings,
  selectedWorker,
  threadById,
  runners,
  controllerOnline,
  isMobile,
  covered,
  sendMode,
  shortcuts,
  onSelectWorker,
  onOpenMessageSender,
  onClosePanel,
  onOpenCreateWorker,
  onOpenEditWorker,
  onArchiveWorker,
  onDisableTeam,
  onToast,
}: {
  accountScope: string;
  leadThread: UnifiedThread;
  workers: readonly OrcaTeamWorker[];
  loadingWorkers: boolean;
  settings: OrcaCollaborationSettings;
  selectedWorker: OrcaTeamWorker | null;
  threadById: ReadonlyMap<string, UnifiedThread>;
  runners: readonly RunnerDevice[];
  controllerOnline: boolean;
  isMobile: boolean;
  covered: boolean;
  sendMode: ComposerSendMode;
  shortcuts: {
    sendMessage: string;
    closeTab: string;
  };
  onSelectWorker: (worker: OrcaTeamWorker) => void;
  onOpenMessageSender?: (thread: UnifiedThread, sender: TranscriptMessageSender) => void;
  onClosePanel: () => void;
  onOpenCreateWorker: () => void;
  onOpenEditWorker: (worker: OrcaTeamWorker) => void;
  onArchiveWorker: (leadThreadId: string, worker: OrcaTeamWorker) => Promise<void>;
  onDisableTeam: (leadThreadId: string) => Promise<void>;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const [workerMenu, setWorkerMenu] = useState<{
    worker: OrcaTeamWorker;
    top: number;
    left: number;
  } | null>(null);
  const [confirmEndOpen, setConfirmEndOpen] = useState(false);
  const [confirmArchiveWorker, setConfirmArchiveWorker] = useState<OrcaTeamWorker | null>(null);
  const [mutating, setMutating] = useState(false);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const workerMenuRef = useRef<HTMLDivElement | null>(null);

  // Dismiss any open menus/confirmations bound to the previous Lead when navigating Leads.
  useEffect(() => {
    setMenuOpen(false);
    setWorkerMenu(null);
    setConfirmEndOpen(false);
    setConfirmArchiveWorker(null);
  }, [leadThread.id]);

  useEffect(() => {
    if (!menuOpen && !workerMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (menuOpen && menuRef.current && target && !menuRef.current.contains(target)) {
        setMenuOpen(false);
      }
      if (workerMenu && workerMenuRef.current && target && !workerMenuRef.current.contains(target)) {
        setWorkerMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        setWorkerMenu(null);
      }
    };
    const onScrollOrResize = () => {
      setWorkerMenu(null);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [menuOpen, workerMenu]);

  const slotState = useMemo(() => orcaWorkerSlotState(workers, settings), [workers, settings]);
  const atHardLimit = slotState === 'hard';

  const selectedWorkerThread = useMemo(() => {
    if (!selectedWorker) return null;
    const key = resolveWorkerThreadKey(leadThread.executorId, selectedWorker);
    const existing = threadById.get(key) ?? null;
    return buildSyntheticWorkerThread(leadThread, selectedWorker, existing, runners);
  }, [leadThread, selectedWorker, threadById, runners]);

  const workerUrlAnchorContext = useMemo<ThreadUrlAnchorContext | undefined>(() => {
    if (!selectedWorkerThread) return undefined;
    const workerRouteIds = selectedWorker
      ? Array.from(new Set([...getOrcaWorkerRouteIds(selectedWorker), selectedWorkerThread.sessionId]))
      : [selectedWorkerThread.sessionId];
    return {
      leadThreadId: leadThread.id,
      workerRouteIds,
    };
  }, [leadThread.id, selectedWorker, selectedWorkerThread]);

  const workerSession = useWorkerThreadSession({
    workerThread: selectedWorkerThread,
    enabled: Boolean(selectedWorkerThread),
    controllerOnline,
    covered: covered || confirmEndOpen || Boolean(confirmArchiveWorker),
    onToast,
  });

  const handleConfirmEnd = async () => {
    if (mutating) return;
    const targetLeadId = leadThread.id;
    setMutating(true);
    try {
      await onDisableTeam(targetLeadId);
      setConfirmEndOpen(false);
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleConfirmArchive = async () => {
    if (!confirmArchiveWorker || mutating) return;
    const targetLeadId = leadThread.id;
    const targetWorker = confirmArchiveWorker;
    setMutating(true);
    try {
      await onArchiveWorker(targetLeadId, targetWorker);
      setConfirmArchiveWorker(null);
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setMutating(false);
    }
  };

  return (
    <section
      className={`nara-orca-panel ${isMobile ? 'is-mobile' : ''}`}
      aria-label={t('orca.panel.title')}
    >
      {/* Top Panel Chrome (mirrors Desktop's right-panel "协同" header) */}
      <header className="nara-orca-header">
        <div className="nara-orca-header-left">
          {isMobile && (
            <button
              type="button"
              className="nara-icon-btn nara-orca-back-btn"
              onClick={onClosePanel}
              title={t('orca.panel.backToLead')}
              aria-label={t('orca.panel.backToLead')}
            >
              <ArrowLeft size={15} />
            </button>
          )}
          <span className="nara-orca-header-title">
            <Users size={13} strokeWidth={1.9} />
            <span>{t('orca.panel.title')}</span>
            {workers.length > 0 && (
              <span className="nara-orca-header-count">{workers.length}</span>
            )}
          </span>
        </div>

        <div className="nara-orca-header-right">
          <div className="nara-orca-menu-anchor" ref={menuRef}>
            <button
              type="button"
              className="nara-icon-btn"
              onClick={() => setMenuOpen((v) => !v)}
              title={t('orca.action.more')}
              aria-label={t('orca.action.more')}
              aria-expanded={menuOpen}
            >
              <EllipsisVertical size={14} />
            </button>
            {menuOpen && (
              <div className="nara-orca-popover-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="nara-orca-menu-item danger"
                  onClick={() => {
                    setMenuOpen(false);
                    setConfirmEndOpen(true);
                  }}
                >
                  <X size={13} />
                  <span>{t('orca.action.stop')}</span>
                </button>
              </div>
            )}
          </div>

          {!isMobile && (
            <button
              type="button"
              className="nara-icon-btn"
              onClick={onClosePanel}
              title={t('orca.panel.toggleClose')}
              aria-label={t('orca.panel.toggleClose')}
            >
              <PanelRightClose size={14} />
            </button>
          )}
        </div>
      </header>

      {/* Worker Pill Strip (+ | Unity | 美术 | 策划) */}
      <div className="nara-orca-pill-bar" role="tablist" aria-label={t('orca.panel.title')}>
        <button
          type="button"
          className="nara-orca-add-btn"
          disabled={!leadThread.executorOnline || !controllerOnline || atHardLimit}
          onClick={onOpenCreateWorker}
          title={
            atHardLimit
              ? t('orca.action.addWorkerLimitReached', { limit: settings.workerHardLimit })
              : t('orca.action.addWorker')
          }
          aria-label={t('orca.action.addWorker')}
        >
          <Plus size={13} />
        </button>

        <div className="nara-orca-pills-scroll">
          {workers.map((worker) => {
            const wKey = resolveWorkerThreadKey(leadThread.executorId, worker);
            const liveThread = threadById.get(wKey);
            const isSelected = selectedWorker?.workerId === worker.workerId;
            const isRunning = worker.status === 'running' || liveThread?.running === true;
            const needsYou = liveThread?.needsYou === true;
            const isDone = !isSelected && worker.status === 'done';
            const isError = worker.status === 'error';
            const pillLabel = formatOrcaWorkerPillLabel(worker);
            const metaParts = [
              worker.role,
              worker.label && worker.label !== worker.role ? worker.label : null,
              worker.model,
              worker.effort,
              worker.executionDevice?.deviceName ?? null,
            ].filter(Boolean);

            return (
              <div
                key={worker.workerId}
                className={`nara-orca-pill-wrap ${isSelected ? 'active' : ''}`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`nara-orca-pill ${isSelected ? 'active' : ''}`}
                  onClick={() => onSelectWorker(worker)}
                  title={metaParts.join(' · ')}
                >
                  <WorkerAgentGlyph worker={worker} running={isRunning} />
                  <span className="nara-orca-pill-label">{pillLabel}</span>
                  {worker.executionDevice?.reachable === false ? (
                    <WifiOff size={11} className="nara-orca-pill-offline" aria-hidden="true" />
                  ) : needsYou ? (
                    <span className="nara-orca-pill-dot needs" aria-hidden="true" />
                  ) : isError ? (
                    <span className="nara-orca-pill-dot error" aria-hidden="true" />
                  ) : isDone ? (
                    <span className="nara-orca-pill-dot done" aria-hidden="true" />
                  ) : null}
                </button>
                {isSelected && (
                  <button
                    type="button"
                    className="nara-orca-pill-more"
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      setWorkerMenu((prev) =>
                        prev?.worker.workerId === worker.workerId
                          ? null
                          : {
                              worker,
                              top: rect.bottom + 6,
                              left: Math.max(8, Math.min(rect.right - 152, window.innerWidth - 160)),
                            },
                      );
                    }}
                    title={t('orca.action.more')}
                    aria-label={t('orca.action.more')}
                    aria-expanded={workerMenu?.worker.workerId === worker.workerId}
                  >
                    <EllipsisVertical size={11} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {workerMenu && (
        <div
          ref={workerMenuRef}
          className="nara-orca-popover-menu pill-menu-fixed"
          role="menu"
          style={{ position: 'fixed', top: workerMenu.top, left: workerMenu.left, right: 'auto' }}
        >
          <button
            type="button"
            role="menuitem"
            className="nara-orca-menu-item"
            onClick={() => {
              const target = workerMenu.worker;
              setWorkerMenu(null);
              onOpenEditWorker(target);
            }}
          >
            <Pencil size={12} />
            <span>{t('orca.action.editWorker')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="nara-orca-menu-item danger"
            onClick={() => {
              const target = workerMenu.worker;
              setWorkerMenu(null);
              setConfirmArchiveWorker(target);
            }}
          >
            <Archive size={12} />
            <span>{t('orca.action.archiveWorker')}</span>
          </button>
        </div>
      )}

      {/* Selected Worker Conversation */}
      <div className="nara-orca-body">
        {selectedWorker?.executionDevice?.reachable === false && (
          <div className="nara-orca-offline-banner" role="status">
            <WifiOff size={13} />
            <span>{t('orca.panel.workerOffline')}</span>
          </div>
        )}

        {loadingWorkers && workers.length === 0 ? (
          <div className="nara-orca-empty">
            <span className="nara-spin" aria-hidden="true">
              <Loader2 size={15} />
            </span>
            <span>{t('orca.panel.loading')}</span>
          </div>
        ) : !selectedWorkerThread ? (
          <div className="nara-orca-empty">
            <Users size={18} style={{ color: 'var(--nara-fg-muted)' }} />
            <div>{t('orca.panel.empty')}</div>
            <div className="nara-orca-empty-actions">
              <button
                type="button"
                className="nara-btn-primary"
                onClick={onOpenCreateWorker}
                disabled={!leadThread.executorOnline || !controllerOnline || atHardLimit}
              >
                <Plus size={13} />
                <span>{t('orca.action.addWorker')}</span>
              </button>
              <button
                type="button"
                className="nara-btn-secondary"
                onClick={() => setConfirmEndOpen(true)}
              >
                {t('orca.action.stop')}
              </button>
            </div>
          </div>
        ) : (
          <ThreadView
            key={selectedWorkerThread.id}
            accountScope={accountScope}
            embedded={true}
            urlAnchorContext={workerUrlAnchorContext}
            featureTabs={[]}
            activeTabId={THREAD_CHAT_TAB_ID}
            activeThread={selectedWorkerThread}
            messages={workerSession.messages}
            streaming={workerSession.streaming}
            pendingInteractions={workerSession.pendingInteractions}
            pendingInteractionsKnown={workerSession.pendingInteractionsKnown}
            inputProjection={workerSession.inputProjection}
            modelSwitchIntent={workerSession.modelSwitchIntent}
            inTurn={workerSession.inTurn}
            awaitingTurnStart={workerSession.awaitingTurnStart}
            loadingMessages={workerSession.loadingMessages}
            hasMoreOlder={workerSession.hasMoreOlder}
            loadingOlder={workerSession.loadingOlder}
            canLoadOlderRemote={controllerOnline && selectedWorkerThread.executorOnline}
            onLoadOlder={workerSession.onLoadOlder}
            onLoadWorkDetails={workerSession.onLoadWorkDetails}
            workDetailsInvalidationRev={workerSession.workDetailsInvalidationRev}
            onTrimToRecentWindow={workerSession.onTrimToRecentWindow}
            onRegisterScrollAnchorCapture={workerSession.onRegisterScrollAnchorCapture}
            shortcuts={shortcuts}
            sendMode={sendMode}
            isMobile={isMobile}
            covered={covered}
            onSelectTab={() => undefined}
            onCloseTab={() => undefined}
            onSwitchModel={workerSession.onSwitchModel}
            onSend={workerSession.onSend}
            onAbort={workerSession.onAbort}
            onResumeQueue={workerSession.onResumeQueue}
            onRetryInputError={workerSession.onRetryInputError}
            onClearInputError={workerSession.onClearInputError}
            onRemoveQueuedInput={workerSession.onRemoveQueuedInput}
            onWithdrawQueuedInput={workerSession.onWithdrawQueuedInput}
            onGetQueuedInputReceipt={workerSession.onGetQueuedInputReceipt}
            onSetQueuedInputEditLock={workerSession.onSetQueuedInputEditLock}
            onSteerQueuedInput={workerSession.onSteerQueuedInput}
            onArchiveToggle={async () => undefined}
            onResolveInteraction={workerSession.onResolveInteraction}
            onOpenMessageSender={onOpenMessageSender}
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
      </div>

      {/* Confirm End Collaboration */}
      {confirmEndOpen && (
        <OrcaConfirmDialog
          title={t('orca.action.stopConfirmTitle')}
          description={t('orca.action.stopConfirmDesc')}
          cancelLabel={t('common.cancel')}
          confirmLabel={t('orca.action.stop')}
          busy={mutating}
          onClose={() => setConfirmEndOpen(false)}
          onConfirm={() => void handleConfirmEnd()}
        />
      )}

      {/* Confirm Archive Worker */}
      {confirmArchiveWorker && (
        <OrcaConfirmDialog
          title={t('orca.action.archiveConfirmTitle', {
            name: formatOrcaWorkerPillLabel(confirmArchiveWorker),
          })}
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
