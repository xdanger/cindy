import type { ReactNode, RefObject } from 'react';
import { Clock, Folders, MessageSquare, SquarePen } from 'lucide-react';
import { api } from '../api';
import {
  AccountAvatarButton,
  type ServerConnectionState,
} from '../components/AccountAvatarButton';
import type { BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { BuddyAvatarStack } from '../components/BuddyAvatar';
import { BotGroupAvatar } from '../components/botGroups/BotGroupAvatar';
import { BuddySidebar } from '../components/BuddySidebar';
import type { BotGroupLocalReadState, UnifiedBotGroup } from '../net/botGroups';
import type { MobileDrawerChromeProps } from '../components/MobileDrawerChrome';
import { ThreadSidebar, type SidebarFilter } from '../components/ThreadSidebar';
import { UpdateNoticeButton } from '../components/UpdateNoticeButton';
import { resolveBuddyPresence, type ExecutorPresence } from '../executorPresence';
import { useI18n } from '../i18n';
import { pickDefaultBuddy } from '../net/buddies';
import type { buildThreadScheduleIndex } from '../schedules';
import type { SyncDiagnosticsState } from '../syncDiagnostics';
import {
  THREAD_CHAT_TAB_ID,
  getThreadTabsState,
  resolveActiveThreadTabId,
} from '../threadTabs';
import type { SearchResultNavigationTarget } from '../components/SidebarConversationSearch';
import type {
  BuddyProfile,
  RunnerDevice,
  UnifiedSchedule,
  UnifiedThread,
} from '../types';
import type { useProjectOrders } from '../useProjectOrders';
import type { useProjects } from '../useProjects';
import {
  AutomationsSidebar,
  MAX_THREADS_PER_RUNNER,
  ProjectsSidebar,
} from './lazyViews';
import type { AppSharedState } from './types';
import type { useActiveThreadSession } from './useActiveThreadSession';
import type { useAppLifecycle } from './useAppLifecycle';
import type { useAppPreferences } from './useAppPreferences';
import type { useAppRouting } from './useAppRouting';
import type { useOrcaCollab } from './useOrcaCollab';
import type { usePendingCreationsState } from './usePendingThreadCreations';
import type { useThreadActions } from './useThreadActions';
import type { useThreadsAndSchedulesSync } from './useThreadsAndSchedulesSync';

export interface AppIconRailProps {
  routing: ReturnType<typeof useAppRouting>;
  prefs: ReturnType<typeof useAppPreferences>;
  lifecycle: ReturnType<typeof useAppLifecycle>;
  buddies: BuddyProfile[];
  botGroups?: UnifiedBotGroup[];
  botGroupsNeedsYou?: boolean;
  botGroupsRunning?: boolean;
  workspaceNavSection: 'buddy' | 'threads' | 'automations' | 'projects';
  activeBuddy: BuddyProfile | null;
  threadsRailTitle: string;
  automationsRailTitle: string;
  projectsRailTitle: string;
  automationsAlertCount: number;
  automationsRunningCount: number;
  onlineRunnerCount: number;
  newsNode: ReactNode;
  accountTriggerRef: RefObject<HTMLButtonElement | null>;
  initials: string;
  accountAvatarUrl?: string | null;
  accountDisplayName: string;
  accountOpen: boolean;
  serverConnectionState: ServerConnectionState;
  avatarOnlineRunnerCount: number;
  connectionAlert: 'offline' | 'warn' | null;
  resolvePresence: (executorId: string, executorOnline: boolean) => ExecutorPresence;
  onSelectBuddies: () => void;
  onSelectThreads: () => void;
  onNewThread: () => void;
  onToggleAccount: () => void;
}

export function AppIconRail({
  routing,
  prefs,
  lifecycle,
  buddies,
  botGroups = [],
  botGroupsNeedsYou = false,
  botGroupsRunning = false,
  workspaceNavSection,
  activeBuddy,
  threadsRailTitle,
  automationsRailTitle,
  projectsRailTitle,
  automationsAlertCount,
  automationsRunningCount,
  onlineRunnerCount,
  newsNode,
  accountTriggerRef,
  initials,
  accountAvatarUrl,
  accountDisplayName,
  accountOpen,
  serverConnectionState,
  avatarOnlineRunnerCount,
  connectionAlert,
  resolvePresence,
  onSelectBuddies,
  onSelectThreads,
  onNewThread,
  onToggleAccount,
}: AppIconRailProps) {
  const { t } = useI18n();
  const { displayShortcuts } = prefs;
  const { versionUpdate, reloadShortcutLabel, handleTriggerReload: onTriggerReload } = lifecycle;
  const { isOverlayOpen, navigate } = routing;
  const onSelectAutomations = () => navigate({ kind: 'automations' });
  const onSelectProjects = () => navigate({ kind: 'projects' });
  const buddiesNeedsYou = buddies.some((b) => b.needsYou) || botGroupsNeedsYou;
  const buddiesRunning = buddies.some((b) => b.running) || botGroupsRunning;
  const singleBuddy = buddies.length === 1 && botGroups.length === 0 ? buddies[0]! : null;
  const buddiesRailLabel = singleBuddy
    ? resolveBuddyPresence(resolvePresence, singleBuddy) === 'offline'
      ? t('buddy.offlineLabel', { name: singleBuddy.name })
      : singleBuddy.name
    : t('nav.buddies');
  const buddiesRailTitle = `${buddiesRailLabel} (${displayShortcuts.goBuddy})`;
  return (
    <nav className="nara-rail" aria-label={t('nav.primary')} inert={isOverlayOpen}>
      <div className="nara-rail-group">
        {(buddies.length > 0 || botGroups.length > 0) && (
          <>
            <button
              type="button"
              className={`nara-rail-buddy-btn ${buddies.length > 1 ? 'is-stack' : ''} ${workspaceNavSection === 'buddy' ? 'active' : ''}`}
              onClick={onSelectBuddies}
              title={buddiesRailTitle}
              aria-label={buddiesRailLabel}
              aria-current={workspaceNavSection === 'buddy' ? 'page' : undefined}
            >
              {buddies.length > 0 ? (
                <BuddyAvatarStack
                  buddies={buddies}
                  activeBuddyId={activeBuddy?.id ?? null}
                  size={32}
                />
              ) : (
                <BotGroupAvatar members={[]} size={30} />
              )}
              {buddiesNeedsYou ? (
                <span className="nara-rail-buddy-dot needs" />
              ) : buddiesRunning ? (
                <span className="nara-rail-buddy-dot running" />
              ) : null}
            </button>

            <div className="nara-rail-divider" aria-hidden="true" />
          </>
        )}

        <button
          type="button"
          className={`nara-rail-btn ${workspaceNavSection === 'threads' ? 'active' : ''}`}
          onClick={onSelectThreads}
          title={threadsRailTitle}
          aria-label={threadsRailTitle}
        >
          <MessageSquare size={18} />
        </button>

        <button
          type="button"
          className={`nara-rail-btn nara-rail-auto-btn ${workspaceNavSection === 'automations' ? 'active' : ''}`}
          onClick={onSelectAutomations}
          title={automationsRailTitle}
          aria-label={automationsRailTitle}
        >
          <Clock size={18} />
          {automationsAlertCount > 0 ? (
            <span className="nara-rail-indicator-dot failed" />
          ) : automationsRunningCount > 0 ? (
            <span className="nara-rail-indicator-dot running" />
          ) : null}
        </button>

        <button
          type="button"
          className={`nara-rail-btn ${workspaceNavSection === 'projects' ? 'active' : ''}`}
          onClick={onSelectProjects}
          title={projectsRailTitle}
          aria-label={projectsRailTitle}
        >
          <Folders size={18} />
        </button>

        <button
          type="button"
          className="nara-rail-btn"
          disabled={onlineRunnerCount === 0}
          onClick={onNewThread}
          title={
            onlineRunnerCount === 0
              ? t('threads.noOnlineDevices')
              : t('threads.newThread', { shortcut: displayShortcuts.newThread })
          }
          aria-label={t('newThread.title')}
        >
          <SquarePen size={17} />
        </button>
      </div>

      <div className="nara-rail-group">
        {versionUpdate.noticeVisible && (
          <UpdateNoticeButton
            variant="rail"
            updating={versionUpdate.updating}
            shortcutLabel={reloadShortcutLabel}
            onTrigger={onTriggerReload}
          />
        )}
        {newsNode}
        <AccountAvatarButton
          buttonRef={accountTriggerRef}
          initials={initials}
          avatarUrl={accountAvatarUrl}
          displayName={accountDisplayName}
          accountOpen={accountOpen}
          connectionState={serverConnectionState}
          onlineRunnerCount={avatarOnlineRunnerCount}
          partialSyncWarning={connectionAlert === 'warn'}
          onClick={onToggleAccount}
        />
      </div>
    </nav>
  );
}

export interface AppSidebarSwitchProps {
  shared: AppSharedState;
  routing: ReturnType<typeof useAppRouting>;
  prefs: ReturnType<typeof useAppPreferences>;
  lifecycle: ReturnType<typeof useAppLifecycle>;
  orca: ReturnType<typeof useOrcaCollab>;
  pendingState: ReturnType<typeof usePendingCreationsState>;
  session: ReturnType<typeof useActiveThreadSession>;
  sync: ReturnType<typeof useThreadsAndSchedulesSync>;
  actions: ReturnType<typeof useThreadActions>;
  workspaceNavSection: 'buddy' | 'threads' | 'automations' | 'projects';
  buddies: BuddyProfile[];
  botGroups: UnifiedBotGroup[];
  botGroupDetails: Readonly<Record<string, BotGroupRemoteChatData>>;
  botGroupReads: Readonly<Record<string, BotGroupLocalReadState>>;
  botGroupsNeedsYou: boolean;
  botGroupsRunning: boolean;
  activeGroupId: string | null;
  activeBuddy: BuddyProfile | null;
  activeBuddyId: string | null;
  activeBuddyThreads: UnifiedThread[];
  threads: UnifiedThread[];
  authScopeKey: string;
  buddySidebarThreads: UnifiedThread[];
  runners: RunnerDevice[];
  nonBuddyThreads: UnifiedThread[];
  activeThreadId: string | null;
  projectOrders: ReturnType<typeof useProjectOrders>;
  projectsPage: ReturnType<typeof useProjects>;
  selectedProjectId: string | null;
  schedules: UnifiedSchedule[];
  scheduleIndex: ReturnType<typeof buildThreadScheduleIndex>;
  selectedAutomationId: string | null;
  schedulesLoading: boolean;
  schedulesSyncedOnce: boolean;
  statusMode: 'active' | 'archived';
  filter: SidebarFilter;
  onSetFilter: (filter: SidebarFilter) => void;
  searchOpen: boolean;
  searchQuery: string;
  syncDiag: SyncDiagnosticsState;
  loadingStatusSwitch: boolean;
  onlineRunnerCount: number;
  onlineRunnerIds: Set<string>;
  limitPerRunner: number;
  initials: string;
  accountAvatarUrl?: string | null;
  accountTitle: string;
  accountOpen: boolean;
  mobileAccountTriggerRef: RefObject<HTMLButtonElement | null>;
  connectionAlert: 'offline' | 'warn' | null;
  serverConnectionState: ServerConnectionState;
  avatarOnlineRunnerCount: number;
  threadsNeedsYouCount: number;
  automationsAlertCount: number;
  automationsRunningCount: number;
  drawerNewsSlot: ReactNode;
  onSelectThreadsNav: () => void;
  onSelectBotGroup: (group: UnifiedBotGroup) => void;
  onOpenBuddySettings: (buddy: BuddyProfile, deviceId?: string) => void;
  onOpenNewThread: (executorId?: string | null, workingDir?: string | null) => void;
  onOpenNewProject: () => void;
  onSelectSearchResult: (target: SearchResultNavigationTarget) => void;
}

export function AppSidebarSwitch({
  shared,
  routing,
  prefs,
  lifecycle,
  orca,
  pendingState,
  session,
  sync,
  actions,
  workspaceNavSection,
  buddies,
  botGroups,
  botGroupDetails,
  botGroupReads,
  botGroupsNeedsYou,
  botGroupsRunning,
  activeGroupId,
  activeBuddy,
  activeBuddyId,
  activeBuddyThreads,
  threads,
  authScopeKey,
  buddySidebarThreads,
  runners,
  nonBuddyThreads,
  activeThreadId,
  projectOrders,
  projectsPage,
  selectedProjectId,
  schedules,
  scheduleIndex,
  selectedAutomationId,
  schedulesLoading,
  schedulesSyncedOnce,
  statusMode,
  filter,
  onSetFilter,
  searchOpen,
  searchQuery,
  syncDiag,
  loadingStatusSwitch,
  onlineRunnerCount,
  onlineRunnerIds,
  limitPerRunner,
  initials,
  accountAvatarUrl,
  accountTitle,
  accountOpen,
  mobileAccountTriggerRef,
  connectionAlert,
  serverConnectionState,
  avatarOnlineRunnerCount,
  threadsNeedsYouCount,
  automationsAlertCount,
  automationsRunningCount,
  drawerNewsSlot,
  onSelectThreadsNav,
  onSelectBotGroup,
  onOpenBuddySettings,
  onOpenNewThread,
  onOpenNewProject,
  onSelectSearchResult,
}: AppSidebarSwitchProps) {
  const {
    setAccountOpen: onSetAccountOpen,
    setSearchOpen: onSetSearchOpen,
    setSearchQuery: onSetSearchQuery,
    setStatusMode: onSetStatusMode,
  } = shared;
  const { navSection, threadTabsByThread, navigate: onNavigate } = routing;
  const {
    filters,
    displayShortcuts,
    isMobile,
    setSidebarOpen: onSetSidebarOpen,
    setMobileDrawerOpen: onSetMobileDrawerOpen,
    handleFiltersChange: onFiltersChange,
  } = prefs;
  const { versionUpdate, reloadShortcutLabel, handleTriggerReload: onTriggerReload } = lifecycle;
  const { sidebarThreads, orcaWorkerViewThread } = orca;
  const { pendingCreationsById } = pendingState;
  const { selectBuddy: onSelectBuddy, openThread: onOpenThread } = session;
  const { showOlderThreads: onShowOlderThreads } = sync;
  const {
    threadContextMenu,
    renamingThreadId,
    sidebarThreadOrderRef,
    openOrcaWorker: onOpenOrcaWorker,
    handleQuickArchiveToggle: onQuickArchiveToggle,
    setThreadContextMenu: onSetThreadContextMenu,
    setRenamingThreadId: onSetRenamingThreadId,
    handleCommitRenameThread: onCommitRenameThread,
    showToast: onShowToast,
  } = actions;
  const { t } = useI18n();

  const closeSearchAndDrawerOnMobile = () => {
    if (!isMobile) return;
    onSetSearchQuery('');
    onSetSearchOpen(false);
    onSetMobileDrawerOpen(false);
  };

  const mobileChrome: MobileDrawerChromeProps = {
    title:
      workspaceNavSection === 'buddy'
        ? t('nav.buddies')
        : workspaceNavSection === 'automations'
          ? t('automations.title')
          : workspaceNavSection === 'projects'
            ? t('projects.title')
            : t('threads.title'),
    navSection,
    buddies,
    hasBotGroups: botGroups.length > 0,
    botGroupsNeedsYou,
    botGroupsRunning,
    activeBuddyId: activeBuddy?.id ?? null,
    initials,
    accountAvatarUrl,
    accountTitle,
    accountOpen,
    accountTriggerRef: mobileAccountTriggerRef,
    connectionAlert,
    serverConnectionState,
    onlineRunnerCount: avatarOnlineRunnerCount,
    threadsNeedsYouCount,
    automationsAlertCount,
    automationsRunningCount,
    canCreateThread: onlineRunnerCount > 0,
    searchOpen,
    searchQuery,
    newsSlot: drawerNewsSlot,
    onSelectBuddy: (buddy) => {
      onSetSearchQuery('');
      onSetSearchOpen(false);
      onSetAccountOpen(false);
      onSelectBuddy(buddy);
      onSetMobileDrawerOpen(false);
    },
    onSelectBuddies: () => {
      onSetSearchQuery('');
      onSetSearchOpen(false);
      onSetAccountOpen(false);
      if (workspaceNavSection === 'buddy' && (activeBuddy || activeGroupId)) return;
      const target = activeBuddy ?? pickDefaultBuddy(buddies, activeBuddyId);
      if (target) {
        onSelectBuddy(target);
        return;
      }
      if (botGroups[0]) {
        onSelectBotGroup(botGroups[0]);
      }
    },
    onSelectThreads: () => {
      onSetAccountOpen(false);
      onSelectThreadsNav();
    },
    onSelectAutomations: () => {
      onSetSearchQuery('');
      onSetSearchOpen(false);
      onSetAccountOpen(false);
      onNavigate({ kind: 'automations' });
    },
    onSelectProjects: () => {
      onSetSearchQuery('');
      onSetSearchOpen(false);
      onSetAccountOpen(false);
      onNavigate({ kind: 'projects' });
    },
    onToggleAccount: () => onSetAccountOpen((v) => !v),
    onCloseDrawer: () => {
      onSetAccountOpen(false);
      onSetMobileDrawerOpen(false);
    },
    onToggleSearch: () => {
      if (
        workspaceNavSection !== 'buddy' &&
        workspaceNavSection !== 'threads' &&
        workspaceNavSection !== 'automations' &&
        workspaceNavSection !== 'projects'
      ) {
        onNavigate({ kind: 'threads', statusMode });
      }
      onSetSearchOpen((v) => {
        if (v) onSetSearchQuery('');
        return !v;
      });
    },
    onSearchChange: onSetSearchQuery,
    onCloseSearch: () => {
      onSetSearchQuery('');
      onSetSearchOpen(false);
    },
    onNewThread: () => {
      onSetSearchQuery('');
      onSetSearchOpen(false);
      onSetMobileDrawerOpen(false);
      onOpenNewThread(null, null);
    },
  };

  const sidebarBottomSlot =
    isMobile && versionUpdate.noticeVisible ? (
      <div className="nara-sidebar-notice-slot">
        <UpdateNoticeButton
          variant="bar"
          updating={versionUpdate.updating}
          shortcutLabel={reloadShortcutLabel}
          onTrigger={onTriggerReload}
        />
      </div>
    ) : null;

  if (workspaceNavSection === 'buddy') {
    return (
      <BuddySidebar
        buddies={buddies}
        botGroups={botGroups}
        botGroupDetails={botGroupDetails}
        botGroupReads={botGroupReads}
        threads={buddySidebarThreads}
        activeBuddyId={activeBuddy?.id ?? null}
        activeGroupId={activeGroupId}
        activeThreadId={activeThreadId}
        toggleSidebarShortcut={displayShortcuts.toggleSidebar}
        isMobile={isMobile}
        mobileChrome={isMobile ? mobileChrome : undefined}
        sidebarBottomSlot={sidebarBottomSlot}
        contextMenuThreadId={threadContextMenu?.threadId ?? null}
        renamingThreadId={renamingThreadId}
        onCommitRenameThread={onCommitRenameThread}
        onCancelRenameThread={() => onSetRenamingThreadId(null)}
        onRenameError={(msg) => onShowToast(msg, 'error')}
        onToggleSidebar={() => onSetSidebarOpen(false)}
        onSelectBuddy={(buddy) => {
          onSelectBuddy(buddy);
          closeSearchAndDrawerOnMobile();
        }}
        onSelectGroup={(group) => {
          onSelectBotGroup(group);
          closeSearchAndDrawerOnMobile();
        }}
        onSelectThread={(buddy, thread) => {
          void onOpenThread(thread, 'buddy', { buddyId: buddy.id });
          closeSearchAndDrawerOnMobile();
        }}
        onOpenBuddySettings={(buddy, deviceId) => {
          closeSearchAndDrawerOnMobile();
          onOpenBuddySettings(buddy, deviceId);
        }}
        onThreadContextMenu={(thread, position, isMain, buddyId) => {
          onSetThreadContextMenu({
            threadId: thread.id,
            position,
            isMainBuddyThread: isMain,
            ...(buddyId ? { buddyId } : {}),
          });
        }}
        onArchiveToggleThread={(thread) => void onQuickArchiveToggle(thread)}
      />
    );
  }

  if (workspaceNavSection === 'projects') {
    return (
      <ProjectsSidebar
        projects={projectsPage.projects}
        selectedProjectId={selectedProjectId}
        loading={projectsPage.loading}
        canCreate={projectsPage.canCreate}
        shortcuts={{ toggleSidebar: displayShortcuts.toggleSidebar }}
        isMobile={isMobile}
        mobileChrome={isMobile ? mobileChrome : undefined}
        sidebarBottomSlot={sidebarBottomSlot}
        onToggleSidebar={() => onSetSidebarOpen(false)}
        onShowOverview={() => {
          onNavigate({ kind: 'projects' });
          if (isMobile) onSetMobileDrawerOpen(false);
        }}
        onSelectProject={(project) => {
          onNavigate({ kind: 'projects', projectId: project.id });
          closeSearchAndDrawerOnMobile();
        }}
        onNewProject={onOpenNewProject}
      />
    );
  }

  if (workspaceNavSection === 'automations') {
    return (
      <AutomationsSidebar
        schedules={schedules}
        selectedScheduleId={selectedAutomationId}
        loading={schedulesLoading && !schedulesSyncedOnce}
        shortcuts={{ toggleSidebar: displayShortcuts.toggleSidebar }}
        isMobile={isMobile}
        mobileChrome={isMobile ? mobileChrome : undefined}
        sidebarBottomSlot={sidebarBottomSlot}
        onToggleSidebar={() => onSetSidebarOpen(false)}
        onSelectSchedule={(schedule) => {
          onNavigate({ kind: 'automations', scheduleId: schedule.id });
          closeSearchAndDrawerOnMobile();
        }}
      />
    );
  }

  return (
    <ThreadSidebar
      threads={sidebarThreads}
      authScopeKey={authScopeKey}
      buddies={buddies}
      runners={runners}
      projectOrders={projectOrders}
      scheduleIndex={scheduleIndex}
      selectedThreadId={
        workspaceNavSection === 'threads' ? (orcaWorkerViewThread?.id ?? activeThreadId) : null
      }
      statusMode={statusMode}
      filter={filter}
      filters={filters}
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      initialLoading={
        (syncDiag.lastThreadsSyncAt === null || loadingStatusSwitch) && syncDiag.inFlightThreads
      }
      canCreateThread={onlineRunnerCount > 0}
      onlineRunnerIds={onlineRunnerIds}
      hasMoreOlder={
        limitPerRunner < MAX_THREADS_PER_RUNNER &&
        (nonBuddyThreads.length >= 20 || threads.filter((item) => !item.isBuddyThread).length >= 20)
      }
      shortcuts={{
        toggleSidebar: displayShortcuts.toggleSidebar,
        searchThreads: displayShortcuts.searchThreads,
        newThread: displayShortcuts.newThread,
      }}
      isMobile={isMobile}
      mobileChrome={isMobile ? mobileChrome : undefined}
      sidebarBottomSlot={sidebarBottomSlot}
      contextMenuThreadId={threadContextMenu?.threadId ?? null}
      renamingThreadId={renamingThreadId}
      onArchiveToggleThread={(thread) => void onQuickArchiveToggle(thread)}
      isThreadPendingCreation={(threadId) => Boolean(pendingCreationsById[threadId])}
      displayedThreadIdsRef={isMobile ? undefined : sidebarThreadOrderRef}
      rememberedTabId={(thread) => {
        const tabId = resolveActiveThreadTabId(getThreadTabsState(threadTabsByThread, thread.id));
        return tabId === THREAD_CHAT_TAB_ID ? undefined : tabId;
      }}
      onToggleSidebar={() => onSetSidebarOpen(false)}
      onToggleSearch={() =>
        onSetSearchOpen((v) => {
          if (v) onSetSearchQuery('');
          return !v;
        })
      }
      onCloseSearch={() => {
        onSetSearchQuery('');
        onSetSearchOpen(false);
      }}
      onSearchChange={onSetSearchQuery}
      onFilterChange={onSetFilter}
      onFiltersChange={onFiltersChange}
      onStatusModeChange={(nextMode) => {
        onSetStatusMode(nextMode);
        onNavigate({ kind: 'threads', statusMode: nextMode });
      }}
      onShowOlder={() => onShowOlderThreads('show-older')}
      onPrefetchThread={(thread) => {
        void api.prefetchThreadMessages(thread.id);
      }}
      onSelectThread={(thread) => {
        void onOpenThread(thread, 'threads');
        closeSearchAndDrawerOnMobile();
      }}
      onSelectSearchResult={(target) => {
        onSelectSearchResult(target);
        if (isMobile) onSetMobileDrawerOpen(false);
      }}
      onSelectWorker={(lead, worker) => {
        onOpenOrcaWorker(lead, worker.sessionId);
        closeSearchAndDrawerOnMobile();
      }}
      onNewThread={() => {
        if (isMobile) onSetMobileDrawerOpen(false);
        onOpenNewThread(null, null);
      }}
      onNewThreadForProject={({ executorId, workingDir }) => {
        if (!onlineRunnerIds.has(executorId)) return;
        closeSearchAndDrawerOnMobile();
        onOpenNewThread(executorId, workingDir);
      }}
      onThreadContextMenu={(thread, position) => {
        onSetThreadContextMenu({ threadId: thread.id, position });
      }}
      onStartRenameThread={(thread) => onSetRenamingThreadId(thread.id)}
      onCommitRenameThread={(thread, nextTitle) => {
        void onCommitRenameThread(thread, nextTitle);
      }}
      onCancelRenameThread={() => onSetRenamingThreadId(null)}
      onRenameError={(msg) => onShowToast(msg, 'error')}
    />
  );
}
