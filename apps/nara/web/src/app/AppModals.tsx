import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { TaskTag } from '@cindy/maker-shared';
import { Gauge, X } from 'lucide-react';
import type { NaraAnnouncement } from '../announcements';
import { api } from '../api';
import type { ColorPaletteId, TextSize } from '../appearance';
import { keepCurrentWorkerSchedules, type ArchiveBoundSchedule } from '../archiveBoundSchedules';
import { AnnouncementModal } from '../components/AnnouncementModal';
import type { OrcaWorkerModalMode } from '../components/OrcaWorkerModal';
import { OverlayPanelModal } from '../components/OverlayPanelModal';
import { ThreadContextMenu } from '../components/ThreadContextMenu';
import { diagnosticsReporter, type DiagnosticsReporterStatus } from '../diagnosticsReporter';
import { formatThreadDisplayTitle, useI18n } from '../i18n';
import { OrcaWorkerArchiveKeptError } from '../orcaWorkerArchive';
import type { NewThreadDraftRestore, NewThreadDraftSubmission } from '../pendingThreadCreation';
import type { DefaultPermissionMode } from '../permissionMode';
import { projectDeviceId } from '../projects';
import type { NotificationCapability, resolveInstallHintKind, ThemeMode } from '../pwa';
import type { NaraRoute, SettingsSection, StatusTab } from '../router';
import type { RunningTaskMoveChoice } from '../runningTaskMove';
import type {
  ComposerSendMode,
  ShortcutActionId,
  ShortcutBindings,
  ShortcutOverrides,
} from '../shortcuts';
import { INITIAL_SYNC_DIAGNOSTICS, type SyncDiagnosticsState } from '../syncDiagnostics';
import { canMarkThreadRead } from '../threadMarkRead';
import type {
  AuthState,
  ControllerStatus,
  LogEntry,
  RunnerDevice,
  UnifiedThread,
  WorktreeRemovalPreflight,
} from '../types';
import type { useOrcaTeam } from '../useOrcaTeam';
import type { useProjects } from '../useProjects';
import type { VersionUpdateState } from '../versionUpdate';
import {
  DeleteMessageConfirmModal,
  ForkSessionConfirmModal,
  NewProjectModal,
  NewThreadModal,
  OrcaEndCollabConfirm,
  OrcaWorkerModal,
  RunningTaskMoveModal,
  SettingsView,
  StatusView,
  ThreadArchiveConfirmModal,
  ThreadCustomSnoozeModal,
  ThreadDeleteConfirmModal,
  ThreadShareModal,
  ThreadTagManagerModal,
  UsageSettings,
} from './lazyViews';
import type {
  DisplayShortcuts,
  RunningMovePromptState,
  TaskMoveNoticeEntry,
  ThreadContextMenuState,
  ThreadModalState,
  ToastNoticeState,
} from './types';

export interface AppModalsProps {
  auth: AuthState;
  authScopeKey: string;
  authScopeKeyRef: MutableRefObject<string>;
  authSessionGenRef: MutableRefObject<number>;
  route: NaraRoute;
  statusTab: StatusTab;
  settingsSection: SettingsSection;
  activeThread: UnifiedThread | null;
  runners: RunnerDevice[];
  threads: UnifiedThread[];
  controller: ControllerStatus | null;
  credentialStorageMode: string;
  logs: LogEntry[];
  syncDiag: SyncDiagnosticsState;
  diagnosticsStatus: DiagnosticsReporterStatus;
  legacyTransportConfirmed: boolean;
  rejoiningDevice: boolean;
  rejoinDeviceError: string | null;
  onRejoinDevice: () => Promise<void>;
  onOpenAgentNetSettings: (deviceId: string) => Promise<void>;
  onRenameRunner: (deviceId: string, name: string) => Promise<void>;
  onRefreshRunners: () => void;
  onForceSync: () => void;
  onSetSyncDiag: Dispatch<SetStateAction<SyncDiagnosticsState>>;
  orcaModalMode: OrcaWorkerModalMode | null;
  setOrcaModalMode: Dispatch<SetStateAction<OrcaWorkerModalMode | null>>;
  orcaEndCollabLeadId: string | null;
  setOrcaEndCollabLeadId: Dispatch<SetStateAction<string | null>>;
  orcaTeam: ReturnType<typeof useOrcaTeam>;
  theme: ThemeMode;
  palette: ColorPaletteId;
  textSize: TextSize;
  colorBlind: boolean;
  shortcutBindings: ShortcutBindings;
  shortcutOverrides: ShortcutOverrides;
  displayShortcuts: DisplayShortcuts;
  allowPwaShortcutAliases: boolean;
  sendMode: ComposerSendMode;
  defaultPermissionMode: DefaultPermissionMode;
  notificationsEnabled: boolean;
  notificationCapability: NotificationCapability;
  versionUpdate: VersionUpdateState;
  installHintKind: ReturnType<typeof resolveInstallHintKind>;
  onChangeSendMode: (next: ComposerSendMode) => void;
  onChangeDefaultPermissionMode: (next: DefaultPermissionMode) => void;
  onThemeChange: (next: ThemeMode) => void;
  onPaletteChange: (next: ColorPaletteId) => void;
  onTextSizeChange: (next: TextSize) => void;
  onColorBlindChange: (next: boolean) => void;
  onToggleNotifications: (next: boolean) => Promise<void>;
  onTestNotification: () => Promise<void>;
  onToggleAutoReload: (next: boolean) => void;
  onInstallApp: () => Promise<void>;
  onUpdateShortcut: (actionId: ShortcutActionId, combo: string) => void;
  onResetShortcut: (actionId: ShortcutActionId) => void;
  onResetAllShortcuts: () => void;
  onRecordingChange: (recording: boolean) => void;
  newProjectOpen: boolean;
  setNewProjectOpen: Dispatch<SetStateAction<boolean>>;
  projectsPage: ReturnType<typeof useProjects>;
  selectedProjectId: string | null;
  newThreadModalMounted: boolean;
  newThreadOpen: boolean;
  newThreadExecutorId: string | null;
  newThreadWorkingDir: string | null;
  newThreadRestoreDraft: NewThreadDraftRestore | null;
  onDraftBusyChange: (busy: boolean) => void;
  onConsumeRestoreDraft: () => void;
  onCloseNewThread: () => void;
  onThreadCreated: (res: { threadId: string; executorId: string; sessionId: string }) => Promise<void>;
  onSubmitNewThreadDraft: (draft: NewThreadDraftSubmission) => void;
  activeAnnouncement: NaraAnnouncement | null;
  onCloseAnnouncement: () => void;
  threadContextMenu: ThreadContextMenuState | null;
  setThreadContextMenu: Dispatch<SetStateAction<ThreadContextMenuState | null>>;
  threadModal: ThreadModalState | null;
  setThreadModal: Dispatch<SetStateAction<ThreadModalState | null>>;
  setRenamingThreadId: Dispatch<SetStateAction<string | null>>;
  findThreadById: (threadId: string) => UnifiedThread | null;
  markReadUnsupportedKeys: ReadonlySet<string>;
  onMarkThreadRead: (thread: UnifiedThread) => Promise<void>;
  onTogglePinThread: (thread: UnifiedThread) => Promise<void>;
  onSnoozeThread: (
    thread: UnifiedThread,
    untilIso: string | null,
    opts?: { rethrow?: boolean },
  ) => Promise<void>;
  onThreadTagsChanged: (thread: UnifiedThread, nextTags: TaskTag[], catalog: TaskTag[]) => void;
  onCopyThreadLink: (thread: UnifiedThread) => Promise<void>;
  onOpenThreadInNewTab: (thread: UnifiedThread) => void;
  onCopyShareInvite: (thread: UnifiedThread, sharedTaskId: string, title: string) => Promise<void>;
  onMoveThreadToProject: (
    thread: UnifiedThread,
    workingDir: string | null,
    projectName?: string,
  ) => Promise<void>;
  onRequestArchiveToggle: (
    thread: UnifiedThread,
    preflightHint?: WorktreeRemovalPreflight | null,
  ) => Promise<void>;
  onRequestDeleteThread: (
    thread: UnifiedThread,
    preflightHint?: WorktreeRemovalPreflight | null,
  ) => Promise<void>;
  onExecuteDeleteThread: (thread: UnifiedThread) => Promise<void>;
  onExecuteArchiveThread: (
    thread: UnifiedThread,
    nextStatus: 'active' | 'archived',
    opts?: { discardWorktreeChanges?: true },
  ) => Promise<boolean>;
  describeArchiveFailure: (err: unknown) => string;
  deleteSchedulesAfterArchive: (
    items: readonly ArchiveBoundSchedule[],
    scope: string,
    sessionGen: number,
    alreadyLeftAlone?: number,
  ) => Promise<void>;
  onExecuteForkThread: (
    thread: UnifiedThread,
    messageClientId?: string,
    draftText?: string,
  ) => Promise<void>;
  onExecuteDeleteMessage: (thread: UnifiedThread, messageClientId: string) => Promise<void>;
  runningMovePrompt: RunningMovePromptState | null;
  onRunningMoveChoice: (choice: RunningTaskMoveChoice | null) => void;
  taskMoveNotices: TaskMoveNoticeEntry[];
  toastNotice: ToastNoticeState | null;
  onScheduleThreadsSync: (reason: string, immediate?: boolean) => void;
  onShowToast: (message: string, kind?: 'info' | 'error') => void;
  onNavigate: (route: NaraRoute) => void;
  onCloseOverlayPanel: () => void;
}

export function AppModals(props: AppModalsProps) {
  const { t } = useI18n();
  const {
    auth,
    authScopeKey,
    authScopeKeyRef,
    authSessionGenRef,
    route,
    activeThread,
    runners,
    threads,
    orcaModalMode,
    setOrcaModalMode,
    orcaEndCollabLeadId,
    setOrcaEndCollabLeadId,
    orcaTeam,
    threadContextMenu,
    setThreadContextMenu,
    threadModal,
    setThreadModal,
    findThreadById,
    runningMovePrompt,
    taskMoveNotices,
    toastNotice,
    onShowToast,
    onNavigate,
    onCloseOverlayPanel,
  } = props;

  const contextMenuTarget = threadContextMenu ? findThreadById(threadContextMenu.threadId) : null;
  const modalTarget = threadModal
    ? (findThreadById(threadModal.threadId) ??
      (threadModal.kind === 'archive' ? threadModal.thread : null))
    : null;

  return (
    <>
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
              onShowToast(
                t('orca.toast.dispatchFailed', { reason: res.dispatchError || '' }).trim(),
                'error',
              );
            }
            props.onScheduleThreadsSync('orca:enable', true);
          }}
          onCreateWorker={async (targetLeadId, opts) => {
            const res = await orcaTeam.createWorker(targetLeadId, opts);
            const taskRequested = Boolean(opts.initialTask?.trim());
            if (res.dispatchError || (taskRequested && res.dispatched === false)) {
              onShowToast(
                t('orca.toast.dispatchFailed', { reason: res.dispatchError || '' }).trim(),
                'error',
              );
            }
            props.onScheduleThreadsSync('orca:worker-create', true);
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
          onToast={onShowToast}
        />
      )}

      {route.kind === 'status' && (
        <StatusView
          tab={props.statusTab}
          onTabChange={(nextTab) => onNavigate({ kind: 'status', tab: nextTab })}
          onClose={onCloseOverlayPanel}
          runners={runners}
          controller={props.controller}
          credentialStorageMode={props.credentialStorageMode}
          logs={props.logs}
          diag={props.syncDiag}
          diagnosticsStatus={props.diagnosticsStatus}
          canRename={true}
          legacyTransportConfirmed={props.legacyTransportConfirmed}
          onOpenAgentNetSettings={props.onOpenAgentNetSettings}
          rejoiningDevice={props.rejoiningDevice}
          rejoinDeviceError={props.rejoinDeviceError}
          onRejoinDevice={props.onRejoinDevice}
          onRenameRunner={props.onRenameRunner}
          deleteScope={
            auth.authenticated && auth.user?.id
              ? { region: auth.region, userId: auth.user.id }
              : null
          }
          onDeleteRunner={async (deviceId, scope) => {
            const result = await api.deleteRunner(deviceId, scope);
            if (!result.deleted) {
              throw Object.assign(new Error('Device was not deleted'), { code: 'NOT_DELETED' });
            }
            onShowToast(t('status.devices.deleted'));
            props.onRefreshRunners();
          }}
          onForceSync={props.onForceSync}
          onClearSyncDiag={() => props.onSetSyncDiag(INITIAL_SYNC_DIAGNOSTICS)}
          onSendDiagnosticsNow={async () => {
            if (!props.controller) return;
            await diagnosticsReporter.sendSnapshot({
              controller: props.controller,
              syncDiag: props.syncDiag,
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
          onClose={onCloseOverlayPanel}
        >
          <UsageSettings runners={runners} auth={auth} />
        </OverlayPanelModal>
      )}

      {route.kind === 'settings' && (
        <SettingsView
          section={props.settingsSection}
          runners={runners}
          onManageDevice={api.manageDevice}
          theme={props.theme}
          palette={props.palette}
          textSize={props.textSize}
          colorBlind={props.colorBlind}
          bindings={props.shortcutBindings}
          overrides={props.shortcutOverrides}
          allowPwaAliases={props.allowPwaShortcutAliases}
          sendMode={props.sendMode}
          defaultPermissionMode={props.defaultPermissionMode}
          notificationsEnabled={props.notificationsEnabled}
          notificationCapability={props.notificationCapability}
          autoReloadOnUpdate={props.versionUpdate.autoReloadEnabled}
          diagnosticsEnabled={props.diagnosticsStatus.enabled}
          installHintKind={props.installHintKind}
          onChangeSendMode={props.onChangeSendMode}
          onChangeDefaultPermissionMode={props.onChangeDefaultPermissionMode}
          onThemeChange={props.onThemeChange}
          onPaletteChange={props.onPaletteChange}
          onTextSizeChange={props.onTextSizeChange}
          onColorBlindChange={props.onColorBlindChange}
          onToggleNotifications={props.onToggleNotifications}
          onTestNotification={props.onTestNotification}
          onToggleAutoReload={props.onToggleAutoReload}
          onToggleDiagnostics={(next) => diagnosticsReporter.setEnabled(next)}
          onInstallApp={props.onInstallApp}
          onSectionChange={(nextSection) => onNavigate({ kind: 'settings', section: nextSection })}
          onUpdateShortcut={props.onUpdateShortcut}
          onResetShortcut={props.onResetShortcut}
          onResetAllShortcuts={props.onResetAllShortcuts}
          onRecordingChange={props.onRecordingChange}
          onClose={onCloseOverlayPanel}
        />
      )}

      {props.newProjectOpen && (
        <NewProjectModal
          runners={runners}
          catalogs={props.projectsPage.catalogs}
          initialDeviceId={projectDeviceId(props.selectedProjectId ?? '')}
          onClose={() => props.setNewProjectOpen(false)}
          onCreated={(projectId, deviceId) => {
            props.setNewProjectOpen(false);
            props.projectsPage.reload(deviceId);
            onNavigate(projectId ? { kind: 'projects', projectId } : { kind: 'projects' });
          }}
        />
      )}

      {props.newThreadModalMounted && (
        <NewThreadModal
          open={props.newThreadOpen}
          accountScope={authScopeKey}
          runners={runners}
          threads={threads}
          preferredExecutorId={props.newThreadExecutorId}
          preferredWorkingDir={props.newThreadWorkingDir}
          restoreDraft={props.newThreadRestoreDraft}
          sendShortcut={props.displayShortcuts.sendMessage}
          sendMode={props.sendMode}
          defaultPermissionMode={props.defaultPermissionMode}
          onRefreshRunners={props.onRefreshRunners}
          onDraftBusyChange={props.onDraftBusyChange}
          onConsumeRestoreDraft={props.onConsumeRestoreDraft}
          onClose={props.onCloseNewThread}
          onCreated={(res) => void props.onThreadCreated(res)}
          onSubmitDraft={props.onSubmitNewThreadDraft}
        />
      )}

      <AnnouncementModal
        announcement={props.activeAnnouncement}
        onClose={props.onCloseAnnouncement}
      />

      {threadContextMenu && contextMenuTarget && (
        <ThreadContextMenu
          thread={contextMenuTarget}
          authScopeKey={authScopeKey}
          position={threadContextMenu.position}
          isMainBuddyThread={threadContextMenu.isMainBuddyThread}
          onClose={() => setThreadContextMenu(null)}
          onMarkRead={
            canMarkThreadRead(contextMenuTarget, runners, props.markReadUnsupportedKeys)
              ? (th) => void props.onMarkThreadRead(th)
              : undefined
          }
          onTogglePin={(th) => void props.onTogglePinThread(th)}
          onSnooze={(th, untilIso) => void props.onSnoozeThread(th, untilIso)}
          onOpenCustomSnooze={(th) => setThreadModal({ kind: 'custom-snooze', threadId: th.id })}
          onStartRename={(th) => props.setRenamingThreadId(th.id)}
          onFork={(th) => setThreadModal({ kind: 'fork', threadId: th.id })}
          onTagsChanged={props.onThreadTagsChanged}
          onOpenTagManager={(th) => setThreadModal({ kind: 'tags', threadId: th.id })}
          onCopyLink={(th) => void props.onCopyThreadLink(th)}
          onOpenInNewTab={props.onOpenThreadInNewTab}
          onOpenShareModal={(th, initialState) =>
            setThreadModal({ kind: 'share', threadId: th.id, initialState })
          }
          onCopyShareInvite={(th, sharedTaskId, title) =>
            void props.onCopyShareInvite(th, sharedTaskId, title)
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
            void props.onMoveThreadToProject(th, workingDir, projectName)
          }
          onArchiveToggle={(th, hint) => void props.onRequestArchiveToggle(th, hint)}
          onRequestDelete={(th, hint) => void props.onRequestDeleteThread(th, hint)}
          onError={(msg) => onShowToast(msg, 'error')}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'delete' && (
        <ThreadDeleteConfirmModal
          thread={modalTarget}
          preflight={threadModal.preflight}
          onClose={() => setThreadModal(null)}
          onConfirm={() => props.onExecuteDeleteThread(modalTarget)}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'archive' && (
        <ThreadArchiveConfirmModal
          thread={modalTarget}
          preflight={threadModal.preflight}
          schedules={threadModal.schedules}
          onClose={() => setThreadModal((prev) => (prev === threadModal ? null : prev))}
          onConfirm={async (opts) => {
            const scope = authScopeKeyRef.current;
            const sessionGen = authSessionGenRef.current;
            const { kept: schedulesToDelete, dropped: schedulesLeftAlone } = opts?.deleteSchedules
              ?.length
              ? await keepCurrentWorkerSchedules(
                  modalTarget,
                  opts.deleteSchedules,
                  api.listOrcaWorkers,
                )
              : { kept: [], dropped: [] };
            if (authScopeKeyRef.current !== scope || authSessionGenRef.current !== sessionGen) {
              return;
            }
            const archived = await props
              .onExecuteArchiveThread(
                modalTarget,
                'archived',
                opts?.discardWorktreeChanges ? { discardWorktreeChanges: true } : undefined,
              )
              .catch((err: unknown) => {
                throw err instanceof OrcaWorkerArchiveKeptError
                  ? new Error(props.describeArchiveFailure(err))
                  : err;
              });
            if (archived && opts?.deleteSchedules?.length) {
              await props.deleteSchedulesAfterArchive(
                schedulesToDelete,
                scope,
                sessionGen,
                schedulesLeftAlone.length,
              );
            }
          }}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'custom-snooze' && (
        <ThreadCustomSnoozeModal
          thread={modalTarget}
          onClose={() => setThreadModal(null)}
          onConfirm={(untilIso) => props.onSnoozeThread(modalTarget, untilIso, { rethrow: true })}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'tags' && (
        <ThreadTagManagerModal
          thread={modalTarget}
          onClose={() => setThreadModal(null)}
          onTagsUpdated={(nextTags, catalog) =>
            props.onThreadTagsChanged(modalTarget, nextTags, catalog)
          }
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'fork' && (
        <ForkSessionConfirmModal
          onClose={() => setThreadModal(null)}
          onConfirm={() =>
            props.onExecuteForkThread(modalTarget, threadModal.messageClientId, threadModal.draftText)
          }
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'delete-message' && (
        <DeleteMessageConfirmModal
          onClose={() => setThreadModal(null)}
          onConfirm={() => props.onExecuteDeleteMessage(modalTarget, threadModal.messageClientId)}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'share' && (
        <ThreadShareModal
          thread={modalTarget}
          initialState={threadModal.initialState}
          initialConfirm={threadModal.initialConfirm}
          onClose={() => setThreadModal(null)}
          onToast={onShowToast}
        />
      )}

      {runningMovePrompt && (
        <RunningTaskMoveModal
          name={runningMovePrompt.name ?? t('threadMove.chat')}
          onChoose={props.onRunningMoveChoice}
        />
      )}

      {taskMoveNotices.length > 0 && (
        <div className="nara-task-move-waits">
          {taskMoveNotices.map((entry) => (
            <div
              key={entry.threadId}
              className="nara-task-move-wait"
              role="status"
              aria-live="polite"
            >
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
    </>
  );
}
