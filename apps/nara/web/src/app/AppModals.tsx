import { useMemo, type Dispatch, type SetStateAction } from 'react';
import { Gauge, X } from 'lucide-react';
import { api } from '../api';
import { keepCurrentWorkerSchedules } from '../archiveBoundSchedules';
import { AnnouncementModal } from '../components/AnnouncementModal';
import { CommandPaletteModal } from '../components/CommandPaletteModal';
import { OverlayPanelModal } from '../components/OverlayPanelModal';
import { ThreadContextMenu } from '../components/ThreadContextMenu';
import { diagnosticsReporter, type DiagnosticsReporterStatus } from '../diagnosticsReporter';
import { formatThreadDisplayTitle, useI18n } from '../i18n';
import { OrcaWorkerArchiveKeptError } from '../orcaWorkerArchive';
import { formatPluginAuthScopeKey, syncPluginCleanupContext } from '../plugins/pluginCleanupScope';
import { projectDeviceId } from '../projects';
import type { resolveInstallHintKind } from '../pwa';
import { resolveBuddyFromRoute } from '../router';
import type { ListReadState } from '../listReadState';
import { INITIAL_SYNC_DIAGNOSTICS, type SyncDiagnosticsState } from '../syncDiagnostics';
import { canMarkThreadRead, canMarkThreadUnread } from '../threadMarkRead';
import type {
  AuthState,
  BuddyProfile,
  ControllerStatus,
  LogEntry,
  RunnerDevice,
  UnifiedThread,
} from '../types';
import type { useProjects } from '../useProjects';
import {
  BuddySettingsModal,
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
import { ToastNotice } from '../components/ToastNotice';
import { TaskOpsModals } from '../components/taskOps/TaskOpsModals';
import { taskSelection } from '../taskOps/taskSelection';
import { formatTaskTitle } from '../taskOps/taskTitle';
import type { BulkTaskActions } from './useBulkTaskActions';
import type { AppSharedState } from './types';
import type { useAppLifecycle } from './useAppLifecycle';
import type { useAppNotifications } from './useAppNotifications';
import type { useAppPreferences } from './useAppPreferences';
import type { useAppRouting } from './useAppRouting';
import type { useOrcaCollab } from './useOrcaCollab';
import type {
  usePendingCreationsState,
  usePendingThreadCreations,
} from './usePendingThreadCreations';
import type { useThreadActions } from './useThreadActions';
import type { useThreadsAndSchedulesSync } from './useThreadsAndSchedulesSync';

export interface AppModalsProps {
  shared: AppSharedState;
  routing: ReturnType<typeof useAppRouting>;
  prefs: ReturnType<typeof useAppPreferences>;
  notifications: ReturnType<typeof useAppNotifications>;
  lifecycle: ReturnType<typeof useAppLifecycle>;
  orca: ReturnType<typeof useOrcaCollab>;
  pendingState: ReturnType<typeof usePendingCreationsState>;
  pendingActions: ReturnType<typeof usePendingThreadCreations>;
  actions: ReturnType<typeof useThreadActions>;
  bulk: BulkTaskActions;
  sync: ReturnType<typeof useThreadsAndSchedulesSync>;
  auth: AuthState;
  authScopeKey: string;
  activeThread: UnifiedThread | null;
  activeThreadBusyOrError?: boolean;
  buddies: BuddyProfile[];
  runners: RunnerDevice[];
  threads: UnifiedThread[];
  controller: ControllerStatus | null;
  credentialStorageMode: string;
  logs: LogEntry[];
  syncDiag: SyncDiagnosticsState;
  deviceListState: ListReadState;
  diagnosticsStatus: DiagnosticsReporterStatus;
  legacyTransportConfirmed: boolean;
  rejoiningDevice: boolean;
  rejoinDeviceError: string | null;
  installHintKind: ReturnType<typeof resolveInstallHintKind>;
  newProjectOpen: boolean;
  setNewProjectOpen: Dispatch<SetStateAction<boolean>>;
  projectsPage: ReturnType<typeof useProjects>;
  selectedProjectId: string | null;
  onRejoinDevice: () => Promise<void>;
  onRenameRunner: (deviceId: string, name: string) => Promise<void>;
  onBuddyDeleted: (buddyId: string, deviceId: string, botId: string) => void;
  onForceSync: () => void;
  homeComposer: { host: HTMLElement | null; mounted: boolean; focusRequest: number };
  onCloseNewThread: () => void;
  commandPaletteOpen: boolean;
  paletteActiveThread: UnifiedThread | null;
  isMac: boolean;
  statusMode: 'active' | 'archived';
  activeBuddyId: string | null;
  canToggleRightSidebar: boolean;
  canCreateThread: boolean;
  canCloseFeatureTab: boolean;
  canRenameActiveThread: boolean;
  onCloseCommandPalette: () => void;
  onPaletteOpenThread: (thread: UnifiedThread) => void;
  paletteGroups:import('../net/botGroups').UnifiedBotGroup[];
  onPaletteGroup:(group:import('../net/botGroups').UnifiedBotGroup)=>void;
  onPaletteBuddySettings:(buddy:BuddyProfile)=>void;
  onPaletteSelectBuddy: (buddy: BuddyProfile) => void;
  creationActions: import('../useBuddyCreation').CreationActions;
  onPaletteNewThread: () => void;
  onPaletteOpenSearch: () => void;
  onPaletteGoThreads: () => void;
  onPaletteCloseFeatureTab: () => void;
}

export function AppModals(props: AppModalsProps) {
  const { t } = useI18n();
  const {
    shared,
    routing,
    prefs,
    notifications,
    lifecycle,
    orca,
    pendingState,
    pendingActions,
    actions,
    sync,
    auth,
    authScopeKey,
    activeThread,
    runners,
    threads,
  } = props;
  const controllerOnline = props.controller?.status === 'online';
  const reachableRunners = useMemo(
    () =>
      controllerOnline ? runners : runners.map((runner) => ({ ...runner, online: false })),
    [controllerOnline, runners],
  );
  const { authScopeKeyRef, authSessionGenRef, setSyncDiag } = shared;
  syncPluginCleanupContext(formatPluginAuthScopeKey(auth), runners);
  const { route, navigate, closeOverlayPanel } = routing;
  const { orcaModalMode, setOrcaModalMode, orcaEndCollabLeadId, setOrcaEndCollabLeadId, orcaTeam } =
    orca;
  const {
    threadContextMenu,
    setThreadContextMenu,
    threadModal,
    setThreadModal,
    findThreadById,
    runningMovePrompt,
    taskMoveNotices,
    verifyingInternalLink,
    toastNotice,
    holdToast,
    closeToast,
    showToast,
  } = actions;

  const rawContextMenuTarget = threadContextMenu
    ? findThreadById(threadContextMenu.threadId)
    : null;
  const contextMenuSidebarTarget = threadContextMenu
    ? orca.sidebarThreads.find((th) => th.id === threadContextMenu.threadId)
    : undefined;
  const contextMenuTarget =
    rawContextMenuTarget && contextMenuSidebarTarget?.orcaWorkers
      ? { ...rawContextMenuTarget, orcaWorkers: contextMenuSidebarTarget.orcaWorkers }
      : rawContextMenuTarget;
  const modalTarget = threadModal
    ? (findThreadById(threadModal.threadId) ??
      (orca.orcaWorkerViewThread?.id === threadModal.threadId
        ? orca.orcaWorkerViewThread
        : undefined) ??
      orca.activeLeadWorkerThreads.find((worker) => worker.id === threadModal.threadId) ??
      (threadModal.kind === 'archive' ? threadModal.thread : null))
    : null;

  return (
    <>
      {orcaModalMode && activeThread && orcaModalMode.leadThreadId === activeThread.id && (
        <OrcaWorkerModal
          key={orcaModalMode.leadThreadId}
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
            sync.scheduleThreadsSync('orca:enable', true);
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
            sync.scheduleThreadsSync('orca:worker-create', true);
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

      {route.kind === 'status' && (
        <StatusView
          tab={routing.statusTab}
          onTabChange={(nextTab) => navigate({ kind: 'status', tab: nextTab })}
          onClose={closeOverlayPanel}
          runners={runners}
          controller={props.controller}
          credentialStorageMode={props.credentialStorageMode}
          logs={props.logs}
          diag={props.syncDiag}
          deviceListState={props.deviceListState}
          diagnosticsStatus={props.diagnosticsStatus}
          canRename={true}
          legacyTransportConfirmed={props.legacyTransportConfirmed}
          onOpenAgentNetSettings={actions.handleOpenAgentNetSettingsFromStatus}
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
            showToast(t('status.devices.deleted'));
            sync.handleRefreshRunners();
          }}
          onForceSync={props.onForceSync}
          onClearSyncDiag={() => setSyncDiag(INITIAL_SYNC_DIAGNOSTICS)}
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
          onClose={closeOverlayPanel}
        >
          <UsageSettings runners={runners} auth={auth} />
        </OverlayPanelModal>
      )}

      {route.kind === 'buddy-settings' && (
        <BuddySettingsModal
          buddy={resolveBuddyFromRoute(route.buddyId, props.buddies)}
          buddyId={route.buddyId}
          section={route.section}
          deviceId={route.deviceId}
          runners={runners}
          onSectionChange={(nextSection) =>
            navigate({
              kind: 'buddy-settings',
              buddyId: route.buddyId,
              section: nextSection,
              ...(route.deviceId ? { deviceId: route.deviceId } : {}),
            })
          }
          onDeviceChange={(nextDeviceId, replaceHistory) =>
            navigate(
              {
                kind: 'buddy-settings',
                buddyId: route.buddyId,
                section: route.section,
                deviceId: nextDeviceId,
              },
              Boolean(replaceHistory),
            )
          }
          onBuddyUpdated={() => sync.scheduleThreadsSync('buddy-settings', true)}
          onBuddyDeleted={props.onBuddyDeleted}
          onToast={showToast}
          onClose={closeOverlayPanel}
        />
      )}

      {route.kind === 'settings' && (
        <SettingsView
          section={routing.settingsSection}
          selectedPluginRunnerId={route.section === 'plugins' ? route.runnerId : undefined}
          selectedPluginId={route.section === 'plugins' ? route.pluginId : undefined}
          auth={auth}
          runners={runners}
          onManageDevice={api.manageDevice}
          onSelectPlugin={(runnerId, pluginId) =>
            navigate({ kind: 'settings', section: 'plugins', runnerId, pluginId })
          }
          onClearPluginSelection={() => navigate({ kind: 'settings', section: 'plugins' })}
          onOpenPluginSurface={(runnerId, pluginId, surface) =>
            navigate({ kind: 'plugin-page', runnerId, pluginId, surface })
          }
          onToast={showToast}
          theme={prefs.theme}
          palette={prefs.palette}
          textSize={prefs.textSize}
          colorBlind={prefs.colorBlind}
          bindings={prefs.shortcutBindings}
          overrides={prefs.shortcutOverrides}
          allowPwaAliases={lifecycle.allowPwaShortcutAliases}
          standaloneWindow={lifecycle.standaloneWindow}
          sendMode={prefs.sendMode}
          defaultPermissionMode={prefs.defaultPermissionMode}
          notificationsEnabled={notifications.notificationsEnabled}
          notificationCapability={notifications.notificationCapability}
          autoReloadOnUpdate={lifecycle.versionUpdate.autoReloadEnabled}
          diagnosticsEnabled={props.diagnosticsStatus.enabled}
          installHintKind={props.installHintKind}
          onChangeSendMode={prefs.handleChangeSendMode}
          onChangeDefaultPermissionMode={prefs.handleChangeDefaultPermissionMode}
          onThemeChange={prefs.handleThemeChange}
          onPaletteChange={prefs.handlePaletteChange}
          onTextSizeChange={prefs.handleTextSizeChange}
          onColorBlindChange={prefs.handleColorBlindChange}
          onToggleNotifications={notifications.handleToggleNotifications}
          onTestNotification={notifications.handleTestNotification}
          onToggleAutoReload={lifecycle.handleToggleAutoReload}
          onToggleDiagnostics={(next) => diagnosticsReporter.setEnabled(next)}
          onInstallApp={notifications.handleInstallApp}
          onSectionChange={(nextSection) => navigate({ kind: 'settings', section: nextSection })}
          onUpdateShortcut={prefs.handleUpdateShortcut}
          onResetShortcut={prefs.handleResetShortcut}
          onResetAllShortcuts={prefs.handleResetAllShortcuts}
          onRecordingChange={prefs.handleRecordingChange}
          onClose={closeOverlayPanel}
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
            navigate(projectId ? { kind: 'projects', projectId } : { kind: 'projects' });
          }}
        />
      )}

      {(pendingState.newThreadModalMounted || props.homeComposer.mounted) && (
        <NewThreadModal
          open={pendingState.newThreadOpen}
          inlineHost={props.homeComposer.host}
          focusRequest={props.homeComposer.focusRequest}
          accountScope={authScopeKey}
          runners={reachableRunners}
          threads={threads}
          preferredExecutorId={pendingState.newThreadExecutorId}
          preferredWorkingDir={pendingState.newThreadWorkingDir}
          restoreDraft={pendingState.newThreadRestoreDraft}
          sendShortcut={prefs.displayShortcuts.sendMessage}
          sendMode={prefs.sendMode}
          defaultPermissionMode={prefs.defaultPermissionMode}
          onRefreshRunners={sync.handleRefreshRunners}
          onDraftBusyChange={lifecycle.handleNewThreadDraftBusyChange}
          onConsumeRestoreDraft={() => pendingState.setNewThreadRestoreDraft(null)}
          onClose={props.onCloseNewThread}
          onCreated={(res) => void pendingActions.handleThreadCreated(res)}
          onSubmitDraft={pendingActions.handleSubmitNewThreadDraft}
        />
      )}

      <AnnouncementModal
        announcement={lifecycle.activeAnnouncement}
        onClose={lifecycle.handleCloseAnnouncement}
      />

      {threadContextMenu && contextMenuTarget && (
        <ThreadContextMenu
          thread={contextMenuTarget}
          authScopeKey={authScopeKey}
          position={threadContextMenu.position}
          isMainBuddyThread={threadContextMenu.isMainBuddyThread}
          onClose={() => setThreadContextMenu(null)}
          onMarkRead={
            canMarkThreadRead(contextMenuTarget, runners, actions.markReadUnsupportedKeys)
              ? (th) => void actions.handleMarkThreadRead(th)
              : undefined
          }
          onMarkUnread={
            canMarkThreadUnread(contextMenuTarget, runners, actions.markUnreadUnsupportedKeys, {
              isBusyOrError: Boolean(
                props.activeThreadBusyOrError && contextMenuTarget.id === activeThread?.id,
              ),
            })
              ? (th) => void actions.handleMarkThreadUnread(th)
              : undefined
          }
          onTogglePin={(th) => void actions.handleTogglePinThread(th)}
          onSnooze={(th, untilIso) => void actions.handleSnoozeThread(th, untilIso)}
          onOpenCustomSnooze={(th) => setThreadModal({ kind: 'custom-snooze', threadId: th.id })}
          onStartRename={(th) => actions.setRenamingThreadId(th.id)}
          onFork={(th) => setThreadModal({ kind: 'fork', threadId: th.id })}
          onAutomate={(th) => navigate({ kind: 'automations', view: 'new', threadId: th.id })}
          onTagsChanged={actions.handleThreadTagsChanged}
          onOpenTagManager={(th) => setThreadModal({ kind: 'tags', threadId: th.id })}
          onCopyLink={(th) =>
            void actions.handleCopyThreadLink(th, actions.threadContextMenu?.buddyId)
          }
          onOpenInNewTab={(th) =>
            actions.handleOpenThreadInNewTab(th, actions.threadContextMenu?.buddyId)
          }
          onSelect={
            actions.threadContextMenu?.isMainBuddyThread ||
            !orca.sidebarThreads.some((item) => item.id === contextMenuTarget.id)
              ? undefined
              : (th) => {
                  taskSelection.start(th.id);
                  if (prefs.isMobile) prefs.setMobileDrawerOpen(true);
                  else prefs.setSidebarOpen(true);
                }
          }
          onOpenShareModal={(th, initialState) =>
            setThreadModal({ kind: 'share', threadId: th.id, initialState })
          }
          onCopyShareInvite={(th, sharedTaskId, title) =>
            void actions.handleCopyShareInvite(th, sharedTaskId, title)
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
            void actions.handleMoveThreadToProject(th, workingDir, projectName)
          }
          onArchiveToggle={(th, hint) => void actions.handleRequestArchiveToggle(th, hint)}
          onRequestDelete={(th, hint) => void actions.handleRequestDeleteThread(th, hint)}
          onError={(msg) => showToast(msg, 'error')}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'delete' && (
        <ThreadDeleteConfirmModal
          thread={modalTarget}
          title={formatTaskTitle(modalTarget, orca.sidebarThreads, t)}
          preflight={threadModal.preflight}
          onClose={() => setThreadModal(null)}
          onConfirm={() => actions.executeDeleteThread(modalTarget)}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'archive' && (
        <ThreadArchiveConfirmModal
          thread={modalTarget}
          title={formatTaskTitle(modalTarget, orca.sidebarThreads, t)}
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
            const archived = await actions
              .executeArchiveThread(
                modalTarget,
                'archived',
                {
                  ...(opts?.discardWorktreeChanges ? { discardWorktreeChanges: true as const } : {}),
                  final: Boolean(opts?.deleteSchedules?.length),
                },
              )
              .catch((err: unknown) => {
                throw err instanceof OrcaWorkerArchiveKeptError
                  ? new Error(actions.describeArchiveFailure(err))
                  : err;
              });
            if (archived && opts?.deleteSchedules?.length) {
              await actions.deleteSchedulesAfterArchive(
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
          onConfirm={(untilIso) => actions.handleSnoozeThread(modalTarget, untilIso, { rethrow: true })}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'tags' && (
        <ThreadTagManagerModal
          thread={modalTarget}
          onClose={() => setThreadModal(null)}
          onTagsUpdated={(nextTags, catalog) =>
            actions.handleThreadTagsChanged(modalTarget, nextTags, catalog)
          }
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'fork' && (
        <ForkSessionConfirmModal
          onClose={() => setThreadModal(null)}
          onConfirm={() =>
            actions.executeForkThread(modalTarget, threadModal.messageClientId, threadModal.draftText)
          }
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'delete-message' && (
        <DeleteMessageConfirmModal
          onClose={() => setThreadModal(null)}
          onConfirm={() => actions.executeDeleteMessage(modalTarget, threadModal.messageClientId)}
        />
      )}

      {threadModal && modalTarget && threadModal.kind === 'share' && (
        <ThreadShareModal
          thread={modalTarget}
          initialState={threadModal.initialState}
          initialConfirm={threadModal.initialConfirm}
          onClose={() => setThreadModal(null)}
          onToast={showToast}
        />
      )}

      {runningMovePrompt && (
        <RunningTaskMoveModal
          name={runningMovePrompt.name ?? t('threadMove.chat')}
          onChoose={actions.handleRunningMoveChoice}
        />
      )}

      <CommandPaletteModal
        open={props.commandPaletteOpen}
        isMac={props.isMac}
        isMobile={prefs.isMobile}
        threads={threads}
        statusMode={props.statusMode}
        activeThread={props.paletteActiveThread}
        canToggleRightSidebar={props.canToggleRightSidebar}
        canCreateThread={props.canCreateThread}
        canCloseFeatureTab={props.canCloseFeatureTab}
        canRenameActiveThread={props.canRenameActiveThread}
        buddies={props.buddies}
        activeBuddyId={props.activeBuddyId}
        displayShortcuts={prefs.displayShortcuts}
        onClose={props.onCloseCommandPalette}
        onOpenThread={props.onPaletteOpenThread}
        groups={props.paletteGroups}
        onGroup={props.onPaletteGroup}
        onBuddySettings={props.onPaletteBuddySettings}
        onSelectBuddy={props.onPaletteSelectBuddy}
        creation={props.creationActions}
        onNewThread={props.onPaletteNewThread}
        onOpenSearch={props.onPaletteOpenSearch}
        onGoThreads={props.onPaletteGoThreads}
        onGoAutomations={() => {
          if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
          navigate({ kind: 'automations' });
        }}
        onGoProjects={() => {
          if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
          navigate({ kind: 'projects' });
        }}
        onOpenStatus={() => {
          if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
          navigate({ kind: 'status', tab: routing.statusTab });
        }}
        onOpenUsage={() => {
          if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
          navigate({ kind: 'usage' });
        }}
        onToggleSidebar={() => prefs.setSidebarOpen((v) => !v)}
        onToggleRightSidebar={() => prefs.setRightSidebarOpen((v) => !v)}
        onOpenSettings={() => {
          if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
          navigate({ kind: 'settings', section: 'general' });
        }}
        onOpenShortcuts={() => {
          if (prefs.isMobile) prefs.setMobileDrawerOpen(false);
          navigate({ kind: 'settings', section: 'shortcuts' });
        }}
        onCycleTheme={() => {
          const cur = prefs.themeRef.current;
          prefs.handleThemeChange(cur === 'system' ? 'light' : cur === 'light' ? 'dark' : 'system');
        }}
        onCloseFeatureTab={props.onPaletteCloseFeatureTab}
        onArchiveToggleThread={(th) => void actions.handleQuickArchiveToggle(th)}
        onTogglePinThread={(th) => void actions.handleTogglePinThread(th)}
        onSnoozeThread={(th) => setThreadModal({ kind: 'custom-snooze', threadId: th.id })}
        onEditTagsThread={(th) => setThreadModal({ kind: 'tags', threadId: th.id })}
        onRenameThread={(th) => actions.setRenamingThreadId(th.id)}
        onForkThread={(th) => setThreadModal({ kind: 'fork', threadId: th.id })}
        onCopyThreadLink={(th) => void actions.handleCopyThreadLink(th)}
        onOpenThreadInNewTab={(th) => actions.handleOpenThreadInNewTab(th)}
        onShareThread={(th) =>
          setThreadModal({ kind: 'share', threadId: th.id, initialState: null })
        }
        onDeleteThread={(th) => void actions.handleRequestDeleteThread(th)}
        onMarkReadThread={
          props.paletteActiveThread &&
          canMarkThreadRead(props.paletteActiveThread, runners, actions.markReadUnsupportedKeys)
            ? (th) => void actions.handleMarkThreadRead(th)
            : undefined
        }
        onMarkUnreadThread={
          props.paletteActiveThread &&
          canMarkThreadUnread(
            props.paletteActiveThread,
            runners,
            actions.markUnreadUnsupportedKeys,
            { isBusyOrError: Boolean(props.activeThreadBusyOrError) },
          )
            ? (th) => void actions.handleMarkThreadUnread(th)
            : undefined
        }
        onSelectTasks={
          orca.sidebarThreads.length > 1
            ? () => {
                props.onPaletteGoThreads();
                taskSelection.start();
                if (prefs.isMobile) prefs.setMobileDrawerOpen(true);
                else prefs.setSidebarOpen(true);
              }
            : undefined
        }
      />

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

      <TaskOpsModals
        bulk={props.bulk}
        onOpenThread={(threadId) => void actions.handleOpenThreadById(threadId)}
        onProjectChanged={props.projectsPage.reload}
      />

      {toastNotice?.kind === 'error' ? (
        <ToastNotice key={toastNotice.id} notice={toastNotice} onHold={holdToast} onClose={closeToast} />
      ) : verifyingInternalLink ? (
        <div className="nara-toast pending" role="status" aria-live="polite">
          {t('route.loadingTarget')}
        </div>
      ) : toastNotice ? (
        <ToastNotice key={toastNotice.id} notice={toastNotice} onHold={holdToast} onClose={closeToast} />
      ) : null}
    </>
  );
}
