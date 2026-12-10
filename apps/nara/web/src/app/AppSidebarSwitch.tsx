import type { MutableRefObject, ReactNode, RefObject } from 'react';
import { Clock, Folders, MessageSquare, SquarePen } from 'lucide-react';
import { api } from '../api';
import {
  AccountAvatarButton,
  type ServerConnectionState,
} from '../components/AccountAvatarButton';
import { BuddyAvatar } from '../components/BuddyAvatar';
import { BuddySidebar } from '../components/BuddySidebar';
import type { MobileDrawerChromeProps } from '../components/MobileDrawerChrome';
import { ThreadSidebar, type SidebarFilter } from '../components/ThreadSidebar';
import { UpdateNoticeButton } from '../components/UpdateNoticeButton';
import { resolveBuddyPresence, type ExecutorPresence } from '../executorPresence';
import { useI18n } from '../i18n';
import { listThreadsForBuddy, pickDefaultBuddy } from '../net/buddies';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type { NaraRoute } from '../router';
import type { buildThreadScheduleIndex } from '../schedules';
import type { SyncDiagnosticsState } from '../syncDiagnostics';
import type { ThreadFiltersState } from '../threadFilters';
import {
  THREAD_CHAT_TAB_ID,
  getThreadTabsState,
  resolveActiveThreadTabId,
  type ThreadTabsMap,
} from '../threadTabs';
import type { BuddyProfile, UnifiedSchedule, UnifiedThread } from '../types';
import type { useProjectOrders } from '../useProjectOrders';
import type { useProjects } from '../useProjects';
import type { VersionUpdateState } from '../versionUpdate';
import {
  AutomationsSidebar,
  MAX_THREADS_PER_RUNNER,
  ProjectsSidebar,
} from './lazyViews';
import type { DisplayShortcuts, NavSection, ThreadContextMenuState } from './types';

export interface AppIconRailProps {
  isOverlayOpen: boolean;
  buddies: BuddyProfile[];
  workspaceNavSection: 'buddy' | 'threads' | 'automations' | 'projects';
  activeBuddy: BuddyProfile | null;
  displayShortcuts: DisplayShortcuts;
  threadsRailTitle: string;
  automationsRailTitle: string;
  projectsRailTitle: string;
  automationsAlertCount: number;
  automationsRunningCount: number;
  onlineRunnerCount: number;
  versionUpdate: VersionUpdateState;
  reloadShortcutLabel: string;
  newsNode: ReactNode;
  accountTriggerRef: RefObject<HTMLButtonElement | null>;
  initials: string;
  accountDisplayName: string;
  accountOpen: boolean;
  serverConnectionState: ServerConnectionState;
  avatarOnlineRunnerCount: number;
  connectionAlert: 'offline' | 'warn' | null;
  resolvePresence: (executorId: string, executorOnline: boolean) => ExecutorPresence;
  onSelectBuddy: (buddy: BuddyProfile) => void;
  onSelectThreads: () => void;
  onSelectAutomations: () => void;
  onSelectProjects: () => void;
  onNewThread: () => void;
  onTriggerReload: () => void;
  onToggleAccount: () => void;
}

export function AppIconRail({
  isOverlayOpen,
  buddies,
  workspaceNavSection,
  activeBuddy,
  displayShortcuts,
  threadsRailTitle,
  automationsRailTitle,
  projectsRailTitle,
  automationsAlertCount,
  automationsRunningCount,
  onlineRunnerCount,
  versionUpdate,
  reloadShortcutLabel,
  newsNode,
  accountTriggerRef,
  initials,
  accountDisplayName,
  accountOpen,
  serverConnectionState,
  avatarOnlineRunnerCount,
  connectionAlert,
  resolvePresence,
  onSelectBuddy,
  onSelectThreads,
  onSelectAutomations,
  onSelectProjects,
  onNewThread,
  onTriggerReload,
  onToggleAccount,
}: AppIconRailProps) {
  const { t } = useI18n();
  return (
    <nav className="nara-rail" aria-label={t('nav.primary')} inert={isOverlayOpen}>
      <div className="nara-rail-group">
        {buddies.map((buddy, idx) => {
          const isSelected = workspaceNavSection === 'buddy' && activeBuddy?.id === buddy.id;
          const shortcutSuffix =
            (activeBuddy ? activeBuddy.id === buddy.id : idx === 0)
              ? ` (${displayShortcuts.goBuddy})`
              : '';
          return (
            <button
              key={buddy.id}
              type="button"
              className={`nara-rail-buddy-btn ${isSelected ? 'active' : ''}`}
              onClick={() => onSelectBuddy(buddy)}
              title={`${resolveBuddyPresence(resolvePresence, buddy) === 'offline' ? t('buddy.offlineLabel', { name: buddy.name }) : buddy.name}${shortcutSuffix}`}
              aria-label={t('buddy.ariaLabel', { name: buddy.name })}
            >
              <BuddyAvatar buddy={buddy} size={32} />
              {buddy.needsYou ? (
                <span className="nara-rail-buddy-dot needs" />
              ) : buddy.running ? (
                <span className="nara-rail-buddy-dot running" />
              ) : null}
            </button>
          );
        })}

        {buddies.length > 0 && <div className="nara-rail-divider" aria-hidden="true" />}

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
  navSection: NavSection;
  workspaceNavSection: 'buddy' | 'threads' | 'automations' | 'projects';
  buddies: BuddyProfile[];
  activeBuddy: BuddyProfile | null;
  activeBuddyId: string | null;
  activeBuddyThreads: UnifiedThread[];
  threads: UnifiedThread[];
  nonBuddyThreads: UnifiedThread[];
  sidebarThreads: UnifiedThread[];
  activeThreadId: string | null;
  orcaWorkerViewThread: UnifiedThread | null;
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
  filters: ThreadFiltersState;
  searchOpen: boolean;
  searchQuery: string;
  syncDiag: SyncDiagnosticsState;
  loadingStatusSwitch: boolean;
  onlineRunnerCount: number;
  onlineRunnerIds: Set<string>;
  limitPerRunner: number;
  displayShortcuts: DisplayShortcuts;
  isMobile: boolean;
  initials: string;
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
  versionUpdate: VersionUpdateState;
  reloadShortcutLabel: string;
  threadContextMenu: ThreadContextMenuState | null;
  renamingThreadId: string | null;
  pendingCreationsById: Record<string, PendingThreadCreation>;
  sidebarThreadOrderRef: MutableRefObject<readonly string[] | null>;
  threadTabsByThread: ThreadTabsMap;
  onTriggerReload: () => void;
  onSelectBuddy: (buddy: BuddyProfile) => void;
  onSelectThreadsNav: () => void;
  onSetSidebarOpen: (open: boolean) => void;
  onSetMobileDrawerOpen: (open: boolean) => void;
  onSetAccountOpen: (next: boolean | ((prev: boolean) => boolean)) => void;
  onSetSearchOpen: (next: boolean | ((prev: boolean) => boolean)) => void;
  onSetSearchQuery: (query: string) => void;
  onSetFilter: (filter: SidebarFilter) => void;
  onFiltersChange: (next: ThreadFiltersState, patch?: Partial<ThreadFiltersState>) => void;
  onSetStatusMode: (next: 'active' | 'archived') => void;
  onShowOlderThreads: (reason: string) => void;
  onOpenThread: (
    thread: UnifiedThread,
    targetNav?: 'buddy' | 'threads',
    opts?: { buddyId?: string },
  ) => Promise<void>;
  onOpenOrcaWorker: (lead: UnifiedThread, workerSessionId: string) => void;
  onOpenNewThread: (executorId?: string | null, workingDir?: string | null) => void;
  onOpenNewProject: () => void;
  onQuickArchiveToggle: (thread: UnifiedThread) => Promise<void>;
  onSetThreadContextMenu: (menu: ThreadContextMenuState | null) => void;
  onSetRenamingThreadId: (threadId: string | null) => void;
  onCommitRenameThread: (thread: UnifiedThread, nextTitle: string) => Promise<void>;
  onShowToast: (message: string, kind?: 'info' | 'error') => void;
  onNavigate: (route: NaraRoute) => void;
}

export function AppSidebarSwitch({
  navSection,
  workspaceNavSection,
  buddies,
  activeBuddy,
  activeBuddyId,
  activeBuddyThreads,
  threads,
  nonBuddyThreads,
  sidebarThreads,
  activeThreadId,
  orcaWorkerViewThread,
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
  filters,
  searchOpen,
  searchQuery,
  syncDiag,
  loadingStatusSwitch,
  onlineRunnerCount,
  onlineRunnerIds,
  limitPerRunner,
  displayShortcuts,
  isMobile,
  initials,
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
  versionUpdate,
  reloadShortcutLabel,
  threadContextMenu,
  renamingThreadId,
  pendingCreationsById,
  sidebarThreadOrderRef,
  threadTabsByThread,
  onTriggerReload,
  onSelectBuddy,
  onSelectThreadsNav,
  onSetSidebarOpen,
  onSetMobileDrawerOpen,
  onSetAccountOpen,
  onSetSearchOpen,
  onSetSearchQuery,
  onSetFilter,
  onFiltersChange,
  onSetStatusMode,
  onShowOlderThreads,
  onOpenThread,
  onOpenOrcaWorker,
  onOpenNewThread,
  onOpenNewProject,
  onQuickArchiveToggle,
  onSetThreadContextMenu,
  onSetRenamingThreadId,
  onCommitRenameThread,
  onShowToast,
  onNavigate,
}: AppSidebarSwitchProps) {
  const { t } = useI18n();

  const closeSearchAndDrawerOnMobile = () => {
    if (!isMobile) return;
    onSetSearchQuery('');
    onSetSearchOpen(false);
    onSetMobileDrawerOpen(false);
  };

  const mobileChrome: MobileDrawerChromeProps = {
    title:
      workspaceNavSection === 'buddy' && activeBuddy
        ? activeBuddy.name
        : workspaceNavSection === 'automations'
          ? t('automations.title')
          : workspaceNavSection === 'projects'
            ? t('projects.title')
            : t('threads.title'),
    navSection,
    buddies,
    activeBuddyId: activeBuddy?.id ?? null,
    initials,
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
      if (listThreadsForBuddy(threads, buddy).length <= 1) {
        onSetMobileDrawerOpen(false);
      }
    },
    onSelectBuddies: () => {
      onSetSearchQuery('');
      onSetSearchOpen(false);
      onSetAccountOpen(false);
      if (workspaceNavSection === 'buddy' && activeBuddy) return;
      const target = activeBuddy ?? pickDefaultBuddy(buddies, activeBuddyId);
      if (!target) return;
      onSelectBuddy(target);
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

  if (workspaceNavSection === 'buddy' && activeBuddy) {
    return (
      <BuddySidebar
        buddy={activeBuddy}
        threads={activeBuddyThreads}
        selectedThreadId={activeThreadId}
        toggleSidebarShortcut={displayShortcuts.toggleSidebar}
        isMobile={isMobile}
        mobileChrome={isMobile ? mobileChrome : undefined}
        sidebarBottomSlot={sidebarBottomSlot}
        contextMenuThreadId={threadContextMenu?.threadId ?? null}
        renamingThreadId={renamingThreadId}
        onToggleSidebar={() => onSetSidebarOpen(false)}
        onSelectThread={(thread) => {
          void onOpenThread(thread, 'buddy', { buddyId: activeBuddy.id });
          if (isMobile) onSetMobileDrawerOpen(false);
        }}
        onThreadContextMenu={(thread, position, isMain) => {
          onSetThreadContextMenu({ threadId: thread.id, position, isMainBuddyThread: isMain });
        }}
        onCommitRenameThread={(thread, nextTitle) => {
          void onCommitRenameThread(thread, nextTitle);
        }}
        onCancelRenameThread={() => onSetRenamingThreadId(null)}
        onRenameError={(msg) => onShowToast(msg, 'error')}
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
      hasMoreOlder={limitPerRunner < MAX_THREADS_PER_RUNNER && nonBuddyThreads.length >= 20}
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
