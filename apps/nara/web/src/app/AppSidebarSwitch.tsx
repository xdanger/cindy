import { useContext, useState, useEffect, useMemo } from 'react';
import type { ReactNode, RefObject } from 'react';
import { Clock, MessageSquare, PanelLeftOpen, SquarePen } from 'lucide-react';
import { api } from '../api';
import { AccountAvatarButton, type ServerConnectionState } from '../components/AccountAvatarButton';
import type { BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { BuddyStrip, useBuddyTasks } from '../components/BuddyStrip';
import { isBuddyMainThread, pickPrimaryThreadForBuddy } from '../net/buddies';
import { resolveBuddyFromRoute, resolveBuddyRouteThreadId } from '../router';
import type { BotGroupLocalReadState, UnifiedBotGroup } from '../net/botGroups';
import { OutboxCountsContext, sumUnsent, useUnsentLabel } from '../components/OutboxMark';
import { conversationGroupId, groupConversationId } from '../outbox';
import type { DesktopSidebarChromeProps } from '../components/DesktopSidebarChrome';
import type { MobileDrawerChromeProps } from '../components/MobileDrawerChrome';
import { ThreadSidebar, type SidebarFilter } from '../components/ThreadSidebar';
import { UpdateNoticeButton } from '../components/UpdateNoticeButton';
import { resolveBuddyPresence, type ExecutorPresence } from '../executorPresence';
import { useI18n } from '../i18n';
import type { buildThreadScheduleIndex } from '../schedules';
import type { SyncDiagnosticsState } from '../syncDiagnostics';
import { THREAD_CHAT_TAB_ID, getThreadTabsState, resolveActiveThreadTabId } from '../threadTabs';
import type { SearchResultNavigationTarget } from '../components/SidebarConversationSearch';
import type { BuddyProfile, RunnerDevice, UnifiedSchedule, UnifiedThread } from '../types';
import type { useProjectOrders } from '../useProjectOrders';
import type { useProjects } from '../useProjects';
import { AutomationsSidebar, MAX_THREADS_PER_RUNNER, ProjectsSidebar } from './lazyViews';
import type { AppSharedState } from './types';
import type { useActiveThreadSession } from './useActiveThreadSession';
import type { useAppLifecycle } from './useAppLifecycle';
import type { useAppPreferences } from './useAppPreferences';
import type { useAppRouting } from './useAppRouting';
import type { useOrcaCollab } from './useOrcaCollab';
import type { usePendingCreationsState } from './usePendingThreadCreations';
import type { useThreadActions } from './useThreadActions';
import type { BulkTaskActions } from './useBulkTaskActions';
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
  automationsAlertCount: number;
  automationsRunningCount: number;
  canCreateThread: boolean;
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
  threadsNeedsYou: boolean;
  threadsRunning: boolean;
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
  automationsAlertCount,
  automationsRunningCount,
  canCreateThread,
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
  threadsNeedsYou,
  threadsRunning,
  onSelectThreads,
  onNewThread,
  onToggleAccount,
}: AppIconRailProps) {
  const { t } = useI18n();
  const { displayShortcuts } = prefs;
  const { versionUpdate, reloadShortcutLabel, handleTriggerReload: onTriggerReload } = lifecycle;
  const { isOverlayOpen, navigate } = routing;
  const onSelectAutomations = () => navigate({ kind: 'automations' });
  const buddiesNeedsYou = buddies.some((b) => b.needsYou) || botGroupsNeedsYou;
  const buddiesRunning = buddies.some((b) => b.running) || botGroupsRunning;
  const unsent = sumUnsent(useContext(OutboxCountsContext));
  const threadsTitle = [threadsRailTitle, useUnsentLabel()(unsent)].filter(Boolean).join(' · ');
  const showSidebarTitle = t('nav.showSidebar', { shortcut: displayShortcuts.toggleSidebar });
  return (
    <nav className="nara-rail" aria-label={t('nav.primary')} inert={isOverlayOpen}>
      <div className="nara-rail-group">
        <button
          type="button"
          className="nara-rail-btn"
          onClick={() => prefs.setSidebarOpen(true)}
          title={showSidebarTitle}
          aria-label={showSidebarTitle}
        >
          <PanelLeftOpen size={17} />
        </button>
        <button
          type="button"
          className="nara-new-thread-circle"
          disabled={!canCreateThread}
          onClick={onNewThread}
          title={
            !canCreateThread
              ? t('threads.noOnlineDevices')
              : t('threads.newThread', { shortcut: displayShortcuts.newThread })
          }
          aria-label={t('newThread.title')}
        >
          <SquarePen size={17} />
        </button>
        <div className="nara-rail-divider" aria-hidden="true" />
        <button
          type="button"
          className={`nara-rail-btn nara-rail-auto-btn ${workspaceNavSection === 'buddy' || workspaceNavSection === 'threads' ? 'active' : ''}`}
          onClick={onSelectThreads}
          title={threadsTitle}
          aria-label={threadsTitle}
        >
          <MessageSquare size={18} />
          {unsent.failed > 0 ? (
            <span className="nara-rail-indicator-dot failed" />
          ) : threadsNeedsYou || buddiesNeedsYou ? (
            <span className="nara-rail-buddy-dot needs" />
          ) : unsent.waiting > 0 ? (
            <span className="nara-rail-indicator-dot waiting" />
          ) : threadsRunning || buddiesRunning ? (
            <span className="nara-rail-indicator-dot running" />
          ) : null}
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
  creation: ReturnType<typeof import('../useBuddyCreation').useBuddyCreation>;
  shared: AppSharedState;
  routing: ReturnType<typeof useAppRouting>;
  prefs: ReturnType<typeof useAppPreferences>;
  lifecycle: ReturnType<typeof useAppLifecycle>;
  orca: ReturnType<typeof useOrcaCollab>;
  pendingState: ReturnType<typeof usePendingCreationsState>;
  session: ReturnType<typeof useActiveThreadSession>;
  sync: ReturnType<typeof useThreadsAndSchedulesSync>;
  actions: ReturnType<typeof useThreadActions>;
  bulk: BulkTaskActions;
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
  activeThreadTabId: string;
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
  canCreateThread: boolean;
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
  desktopChrome?: DesktopSidebarChromeProps;
  onSelectThreadsNav: () => void;
  onSelectBotGroup: (group: UnifiedBotGroup) => void;
  onOpenBuddySettings: (buddy: BuddyProfile, deviceId?: string) => void;
  onOpenNewThread: (executorId?: string | null, workingDir?: string | null) => void;
  onOpenNewProject: () => void;
  onSelectSearchResult: (target: SearchResultNavigationTarget) => void;
}

export function AppSidebarSwitch({
  creation,
  shared,
  routing,
  prefs,
  lifecycle,
  orca,
  pendingState,
  session,
  sync,
  actions,
  bulk,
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
  activeThreadTabId,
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
  canCreateThread,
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
  desktopChrome,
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
  const { route, navSection, threadTabsByThread, navigate: onNavigate } = routing;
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
      workspaceNavSection === 'automations'
        ? t('automations.title')
        : workspaceNavSection === 'projects'
          ? t('projects.title')
          : t('threads.title'),
    navSection,
    buddies,
    botGroupsNeedsYou,
    botGroupsRunning,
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
    canCreateThread,
    searchOpen,
    searchQuery,
    newsSlot: drawerNewsSlot,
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
    onToggleAccount: () => onSetAccountOpen((v) => !v),
    onCloseDrawer: () => {
      onSetAccountOpen(false);
      onSetMobileDrawerOpen(false);
    },
    onHome: () => {
      onSetSearchQuery('');
      onSetSearchOpen(false);
      onSetAccountOpen(false);
      onNavigate({ kind: 'threads', statusMode: 'active' });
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

  const owner = workspaceNavSection === 'buddy' && !activeGroupId ? activeBuddy : null;
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => setDismissed(null), [owner?.id]);
  const tasks = useBuddyTasks(buddies, buddySidebarThreads);
  const scoped = owner && dismissed !== owner.id && !searchQuery.trim() ? owner : null;
  const clearBuddy = () => setDismissed(owner?.id ?? null);
  const isViewingMainChat = (buddy: BuddyProfile) => {
    if (route.kind !== 'buddy' || route.workerId || orcaWorkerViewThread) return false;
    if (activeThreadTabId !== THREAD_CHAT_TAB_ID) return false;
    if (route.tabId && route.tabId !== THREAD_CHAT_TAB_ID) return false;
    if (!activeThreadId) return false;
    const isMain =
      isBuddyMainThread(buddy, activeThreadId) ||
      (!buddy.canonicalThreadId && pickPrimaryThreadForBuddy(threads, buddy)?.id === activeThreadId);
    if (!isMain) return false;
    if (resolveBuddyFromRoute(route.buddyId, buddies)?.id !== buddy.id) return false;
    return (
      !route.threadId ||
      resolveBuddyRouteThreadId(route.buddyId, route.threadId, buddy) === activeThreadId
    );
  };
  const scopedTasks = scoped ? tasks.get(scoped.id) : undefined;
  const taskThreads = useMemo(
    () =>
      scopedTasks?.map((item) => ({
        ...item.thread,
        running: item.isRunning,
        needsYou: item.status === 'awaiting' || item.status === 'error' || item.unreadDone,
      })) ?? [],
    [scopedTasks],
  );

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
        desktopChrome={desktopChrome}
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
        desktopChrome={desktopChrome}
        sidebarBottomSlot={sidebarBottomSlot}
        onToggleSidebar={() => onSetSidebarOpen(false)}
        onSelectSchedule={(schedule) => {
          onNavigate({ kind: 'automations', scheduleId: schedule.id });
          closeSearchAndDrawerOnMobile();
        }}
        runners={runners}
        onCreate={(template) => {
          onNavigate({ kind: 'automations', view: 'new', ...template });
          closeSearchAndDrawerOnMobile();
        }}
      />
    );
  }

  return (
    <ThreadSidebar
      threads={scoped ? taskThreads : sidebarThreads}
      buddyTasks={scopedTasks}
      scopedBuddy={scoped}
      onClearBuddy={clearBuddy}
      buddyStrip={
        <BuddyStrip
          creation={creation.actions}
          stages={creation.stages}
          buddies={buddies}
          threads={buddySidebarThreads}
          tasks={tasks}
          botGroups={botGroups}
          botGroupDetails={botGroupDetails}
          botGroupReads={botGroupReads}
          activeBuddyId={scoped?.id ?? null}
          activeGroupId={activeGroupId}
          isMobile={isMobile}
          drawerOpen={prefs.mobileDrawerOpen}
          query={searchOpen ? searchQuery : ''}
          onSelectBuddy={(buddy, action) => {
            if (action === 'avatar' && scoped?.id === buddy.id && isViewingMainChat(buddy)) {
              clearBuddy();
              return;
            }
            setDismissed(null);
            onSetSearchQuery('');
            onSetSearchOpen(false);
            onSelectBuddy(buddy, { openChat: action === 'avatar' });
            if (isMobile && action !== 'showTasks') onSetMobileDrawerOpen(false);
          }}
          onSelectGroup={(group) => {
            onSetSearchQuery('');
            onSetSearchOpen(false);
            onSelectBotGroup(group);
            closeSearchAndDrawerOnMobile();
          }}
          onOpenBuddySettings={onOpenBuddySettings}
          onThreadContextMenu={(thread, position, isMain, buddyId) =>
            onSetThreadContextMenu({
              threadId: thread.id,
              position,
              isMainBuddyThread: isMain,
              buddyId,
            })
          }
        />
      }
      authScopeKey={authScopeKey}
      buddies={buddies}
      runners={runners}
      projectOrders={projectOrders}
      scheduleIndex={scheduleIndex}
      selectedThreadId={
        scoped
          ? activeThreadId
          : workspaceNavSection === 'threads'
            ? (orcaWorkerViewThread?.id ?? activeThreadId)
            : null
      }
      statusMode={statusMode}
      filter={filter}
      filters={filters}
      searchOpen={searchOpen}
      searchQuery={searchQuery}
      initialLoading={
        (syncDiag.lastThreadsSyncAt === null || loadingStatusSwitch) && syncDiag.inFlightThreads
      }
      canCreateThread={canCreateThread}
      onlineRunnerIds={onlineRunnerIds}
      hasMoreOlder={
        !scoped &&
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
      desktopChrome={desktopChrome}
      sidebarBottomSlot={sidebarBottomSlot}
      contextMenuThreadId={threadContextMenu?.threadId ?? null}
      renamingThreadId={renamingThreadId}
      onArchiveToggleThread={(thread) => void onQuickArchiveToggle(thread)}
      bulk={bulk}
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
        if (scoped) void onOpenThread(thread, 'buddy', { buddyId: scoped.id });
        else void onOpenThread(thread, 'threads');
        closeSearchAndDrawerOnMobile();
      }}
      onSelectSearchResult={(target) => {
        onSelectSearchResult(target);
        if (isMobile) onSetMobileDrawerOpen(false);
      }}
      activeConversationId={activeGroupId ? groupConversationId(activeGroupId) : null}
      onOpenConversation={(id) => {
        const groupId = conversationGroupId(id);
        const group = botGroups.find((candidate) => candidate.id === groupId);
        const lead = threads.find((item) => item.orcaWorkers?.some((worker) => worker.id === id));
        const thread = [...nonBuddyThreads, ...buddySidebarThreads].find((item) => item.id === id);
        if (group) onSelectBotGroup(group);
        else if (lead) onOpenOrcaWorker(lead, id.split('::')[1] ?? '');
        else if (thread) void onOpenThread(thread, 'threads');
        else if (!groupId) routing.navigate({ kind: 'threads', statusMode: 'active', threadId: id });
        closeSearchAndDrawerOnMobile();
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
        onSetThreadContextMenu({ threadId: thread.id, position, buddyId: scoped?.id });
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
