import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderClosed,
  History,
  ListChecks,
  ListFilter,
  PanelLeftClose,
  Pin,
  Search,
  SquarePen,
  Users,
  WifiOff,
  X,
} from 'lucide-react';
import { setThreadPreviewsShown, useThreadPreviewsShown } from '../threadListDensity';
import { OutboxMark, UnsentButton } from './OutboxMark';
import { ThreadPrMark } from './PrMarks';
import { ThreadAge } from './ThreadAge';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import type { BuddyProfile, RunnerDevice, UnifiedThread } from '../types';
import {
  formatRelativeScheduleTime,
  formatScheduleCadence,
  getSchedulesForThread,
  type ThreadScheduleIndex,
} from '../schedules';
import { formatThreadDisplayTitle, useI18n, type MessageKey } from '../i18n';
import { isImeComposing } from '../ime';
import { createBuddyOwnerResolver } from '../net/buddyTasks';
import { BuddyAvatar } from './BuddyAvatar';
import { InlineThreadRename, ThreadTagDots, threadTitleTagColor } from './ThreadContextMenu';
import { ProjectIcon } from './ProjectIcon';
import { ScheduleClock } from './ScheduleClock';
import { ThreadCrystal } from './ThreadCrystal';
import { resolveContextMenuAnchor, resolveThreadMenuCapabilities } from '../threadContextMenuModel';
import {
  ThreadHoverCardPortal,
  useThreadHoverCardController,
  type ThreadHoverEntry,
} from './ThreadHoverCard';
import {
  DesktopSidebarFooter,
  DesktopSidebarHeader,
  type DesktopSidebarChromeProps,
} from './DesktopSidebarChrome';
import {
  MobileDrawerDock,
  MobileDrawerHeader,
  type MobileDrawerChromeProps,
} from './MobileDrawerChrome';
import {
  countWaitingOnFacets,
  type CustomProjectOrders,
  DEFAULT_THREAD_FILTERS,
  filterThreads,
  getThreadRecencyTimestamp,
  groupThreadsByProject,
  hasActiveFilters,
  listProjectFacets,
  NO_PROJECT_KEY,
  resolveEffectiveWaitingOn,
  resolveProjectGroupNewThreadTarget,
  TIME_RANGE_OPTIONS,
  type SidebarStatusFilter,
  type ThreadFiltersState,
  type TimeRangeFilter,
  type WaitingOnFilter,
} from '../threadFilters';
import { focusFirstThreadListRow, handleThreadListKeyDown } from '../threadListNavigation';
import { useHorizontalScrollStrip } from '../useHorizontalScrollStrip';
import { loadCollapsedOrcaLeads, saveCollapsedOrcaLeads } from '../orca';
import { formatOrcaWorkerName } from '../orcaWorkerName';
import { useSidebarScrollAnchor } from '../sidebarScrollAnchor';
import { useExecutorPresence } from '../executorPresence';
import { threadRowHref, threadRowLinkProps } from '../threadRowLink';
import { workerRowKey } from '../threadRemovalNavigation';
import { listDisplayedTopLevelThreads, publishNumberTargets } from '../numberShortcutTargets';
import { BulkTaskBar } from './taskOps/BulkTaskBar';
import { usePointerRow } from './taskOps/usePointerRow';
import { useSidebarTaskSelection } from './taskOps/useSidebarTaskSelection';
import { taskSelection } from '../taskOps/taskSelection';
import type { BulkTaskActions } from '../app/useBulkTaskActions';
import { useDismissableLayer } from './useDismissableLayer';
import {
  SidebarConversationSearch,
  focusFirstConversationSearchItem,
  type SearchResultNavigationTarget,
} from './SidebarConversationSearch';

const TIME_RANGE_LABEL_KEYS: Record<TimeRangeFilter, MessageKey> = {
  all: 'threads.filter.time.all',
  '6h': 'threads.filter.time.6h',
  '12h': 'threads.filter.time.12h',
  '24h': 'threads.filter.time.24h',
  '72h': 'threads.filter.time.72h',
};

const TIME_RANGE_SHORT_KEYS: Record<Exclude<TimeRangeFilter, 'all'>, MessageKey> = {
  '6h': 'threads.filter.timeShort.6h',
  '12h': 'threads.filter.timeShort.12h',
  '24h': 'threads.filter.timeShort.24h',
  '72h': 'threads.filter.timeShort.72h',
};

const WAITING_ON_LABEL_KEYS: Record<WaitingOnFilter, MessageKey> = {
  all: 'threads.filter.waiting.all',
  anything: 'threads.filter.waiting.anything',
  user: 'threads.filter.waiting.user',
  schedule: 'threads.filter.waiting.schedule',
};

export type SidebarFilter = SidebarStatusFilter;

type OpenSubmenu = 'time' | 'project' | 'waiting' | null;

/** Dwell before a hovered or focused row counts as intent to open it; a sweep across the list stays under it. */
const THREAD_PREFETCH_INTENT_DELAY_MS = 100;

/**
 * Tells the host which thread the user is about to open, so it can have that conversation
 * ready: after a short dwell on hover or keyboard focus, and at once on press.
 */
function useThreadPrefetchIntent(
  onPrefetchThread: ((thread: UnifiedThread) => void) | undefined,
  selectedThreadId: string | null,
) {
  const timerRef = useRef<number | null>(null);
  const latestRef = useRef({ onPrefetchThread, selectedThreadId });
  latestRef.current = { onPrefetchThread, selectedThreadId };

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const notify = useCallback((thread: UnifiedThread) => {
    const latest = latestRef.current;
    if (thread.id !== latest.selectedThreadId) latest.onPrefetchThread?.(thread);
  }, []);

  const schedule = useCallback(
    (thread: UnifiedThread) => {
      cancel();
      if (!latestRef.current.onPrefetchThread) return;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        notify(thread);
      }, THREAD_PREFETCH_INTENT_DELAY_MS);
    },
    [cancel, notify],
  );

  const now = useCallback(
    (thread: UnifiedThread) => {
      cancel();
      notify(thread);
    },
    [cancel, notify],
  );

  useEffect(() => cancel, [cancel]);

  return { schedule, cancel, now };
}

interface ProjectActionTooltipState {
  key: string;
  label: string;
  top: number;
  left: number;
  below: boolean;
  describedEl: HTMLElement | null;
}

interface ProjectActionTooltipController {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ProjectActionTooltipState | null;
  show: (key: string, label: string, el: HTMLElement) => void;
  dismiss: (key?: string) => void;
  toggle: (key: string, label: string, el: HTMLElement) => void;
}

function createProjectActionTooltipStore(): ProjectActionTooltipController {
  let snapshot: ProjectActionTooltipState | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const show = (key: string, label: string, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    const below = rect.top < 40;
    const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const top = below ? rect.bottom + 6 : rect.top - 6;
    const left = Math.max(12, Math.min(rect.left + rect.width / 2, viewportWidth - 12));
    const describedEl =
      el instanceof HTMLButtonElement
        ? el
        : el.querySelector<HTMLElement>('.nara-group-new-thread-btn');
    if (
      snapshot &&
      snapshot.key === key &&
      snapshot.label === label &&
      snapshot.top === top &&
      snapshot.left === left &&
      snapshot.below === below &&
      snapshot.describedEl === describedEl
    ) {
      return;
    }
    snapshot = { key, label, top, left, below, describedEl };
    emit();
  };

  const dismiss = (key?: string) => {
    if (!snapshot) return;
    if (key !== undefined && snapshot.key !== key) return;
    snapshot = null;
    emit();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    show,
    dismiss,
    toggle: (key, label, el) => {
      if (snapshot?.key === key) {
        dismiss(key);
      } else {
        show(key, label, el);
      }
    },
  };
}

function useProjectActionTooltipController(): ProjectActionTooltipController {
  const controllerRef = useRef<ProjectActionTooltipController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createProjectActionTooltipStore();
  }
  return controllerRef.current;
}

function ProjectActionTooltipPortal({
  controller,
  tooltipId,
  labelsByKey,
}: {
  controller: ProjectActionTooltipController;
  tooltipId: string;
  labelsByKey: ReadonlyMap<string, string>;
}) {
  const tooltip = useSyncExternalStore(controller.subscribe, controller.getSnapshot, () => null);
  const activeLabel = tooltip ? (labelsByKey.get(tooltip.key) ?? null) : null;
  const isOpen = tooltip !== null && activeLabel !== null;
  const visible = isOpen && typeof document !== 'undefined';

  useDismissableLayer({
    enabled: isOpen,
    isInside: (target) =>
      target instanceof Element && target.closest('.nara-group-new-thread-wrap') !== null,
    pointerCapture: true,
    onPointerDownOutside: () => controller.dismiss(),
  });

  useEffect(() => {
    if (tooltip && activeLabel === null) controller.dismiss();
  }, [tooltip, activeLabel, controller]);

  useLayoutEffect(() => {
    const el = visible ? (tooltip?.describedEl ?? null) : null;
    if (!el) return;
    el.setAttribute('aria-describedby', tooltipId);
    return () => {
      if (el.getAttribute('aria-describedby') === tooltipId) {
        el.removeAttribute('aria-describedby');
      }
    };
  }, [visible, tooltip?.describedEl, tooltipId]);

  if (!visible || !tooltip || activeLabel === null) return null;

  return createPortal(
    <div
      id={tooltipId}
      role="tooltip"
      className={`nara-group-action-tooltip ${tooltip.below ? 'is-below' : ''}`}
      style={{
        top: tooltip.top,
        left: tooltip.left,
      }}
    >
      {activeLabel}
    </div>,
    document.body,
  );
}

const EMPTY_BUDDIES: readonly BuddyProfile[] = [];

export function ThreadSidebar({
  threads, buddyStrip, scopedBuddy, onClearBuddy, buddyTasks,
  authScopeKey,
  buddies = EMPTY_BUDDIES,
  runners,
  projectOrders,
  scheduleIndex,
  selectedThreadId,
  statusMode,
  filter,
  filters: savedFilters,
  searchOpen,
  searchQuery,
  initialLoading,
  canCreateThread,
  onlineRunnerIds,
  hasMoreOlder,
  shortcuts,
  isMobile = false,
  mobileChrome,
  desktopChrome,
  sidebarBottomSlot,
  onToggleSidebar,
  onToggleSearch,
  onCloseSearch,
  onSearchChange,
  onFilterChange,
  onFiltersChange,
  onStatusModeChange,
  onShowOlder,
  onSelectThread,
  onSelectSearchResult,
  onSelectWorker,
  activeConversationId,
  onOpenConversation,
  onPrefetchThread,
  onNewThread,
  onNewThreadForProject,
  contextMenuThreadId = null,
  renamingThreadId = null,
  onThreadContextMenu,
  onStartRenameThread,
  onCommitRenameThread,
  onCancelRenameThread,
  onRenameError,
  onArchiveToggleThread,
  bulk,
  isThreadPendingCreation,
  displayedThreadIdsRef,
  rememberedTabId,
}: {
  threads: UnifiedThread[];
  buddyStrip?: ReactNode;
  scopedBuddy?: BuddyProfile|null;
  buddyTasks?:import('../net/buddyTasks').BuddyDispatchedTaskItem[];
  onClearBuddy?:()=>void;
  authScopeKey?: string;
  buddies?: readonly BuddyProfile[];
  runners?: readonly RunnerDevice[];
  projectOrders?: CustomProjectOrders;
  scheduleIndex?: ThreadScheduleIndex;
  selectedThreadId: string | null;
  statusMode: 'active' | 'archived';
  filter: SidebarFilter;
  filters: ThreadFiltersState;
  searchOpen: boolean;
  searchQuery: string;
  initialLoading: boolean;
  canCreateThread: boolean;
  onlineRunnerIds?: ReadonlySet<string>;
  hasMoreOlder: boolean;
  shortcuts: {
    toggleSidebar: string;
    searchThreads: string;
    newThread: string;
  };
  isMobile?: boolean;
  mobileChrome?: MobileDrawerChromeProps;
  desktopChrome?: DesktopSidebarChromeProps;
  sidebarBottomSlot?: ReactNode;
  onToggleSidebar: () => void;
  onToggleSearch: () => void;
  onCloseSearch: () => void;
  onSearchChange: (q: string) => void;
  onFilterChange: (next: SidebarFilter) => void;
  onFiltersChange: (next: ThreadFiltersState, patch?: Partial<ThreadFiltersState>) => void;
  onStatusModeChange: (next: 'active' | 'archived') => void;
  onShowOlder: () => void;
  onSelectThread: (thread: UnifiedThread) => void;
  onSelectSearchResult?: (target: SearchResultNavigationTarget) => void;
  /** Opens one of a Lead's Workers, which are its child rows. */
  onSelectWorker?: (lead: UnifiedThread, worker: UnifiedThread) => void;
  activeConversationId?: string | null;
  onOpenConversation?: (conversationId: string) => void;
  /** The user is likely to open this thread next (hover dwell, keyboard focus, or press). */
  onPrefetchThread?: (thread: UnifiedThread) => void;
  onNewThread: () => void;
  onNewThreadForProject?: (target: { executorId: string; workingDir: string }) => void;
  contextMenuThreadId?: string | null;
  renamingThreadId?: string | null;
  onThreadContextMenu?: (thread: UnifiedThread, position: { x: number; y: number }) => void;
  onStartRenameThread?: (thread: UnifiedThread) => void;
  onCommitRenameThread?: (thread: UnifiedThread, nextTitle: string) => void;
  onCancelRenameThread?: () => void;
  onRenameError?: (message: string) => void;
  onArchiveToggleThread?: (thread: UnifiedThread) => void;
  bulk?: Pick<BulkTaskActions, 'progress' | 'run'>;
  /** Optimistic rows whose thread does not exist on the runner yet cannot be archived. */
  isThreadPendingCreation?: (threadId: string) => boolean;
  displayedThreadIdsRef?: MutableRefObject<readonly string[] | null>;
  rememberedTabId?: (thread: UnifiedThread) => string | undefined;
}) {
  const { t, locale } = useI18n();
  const resolvePresence = useExecutorPresence();
  const filters = useMemo(()=>scopedBuddy ? {...savedFilters,groupByProject:false} : savedFilters,[scopedBuddy,savedFilters]);
  const buddyOwnerResolver = useMemo(() => createBuddyOwnerResolver(buddies), [buddies]);
  const hoverEnabled = !isMobile && !contextMenuThreadId && !renamingThreadId;
  const hoverController = useThreadHoverCardController(hoverEnabled);
  const onRowPointerEnter = hoverController.onRowPointerEnter;
  const dismissHover = hoverController.dismiss;
  const prefetchIntent = useThreadPrefetchIntent(onPrefetchThread, selectedThreadId);
  const projectActionTooltipId = useId();
  const projectActionTooltip = useProjectActionTooltipController();
  const hoverEntries = new Map<string, ThreadHoverEntry>();
  const projectActionLabels = new Map<string, string>();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchResultsRef = useRef<HTMLDivElement | null>(null);
  const firstSearchResultRef = useRef<SearchResultNavigationTarget | null>(null);
  const filterWrapRef = useRef<HTMLDivElement | null>(null);
  const threadListRef = useRef<HTMLDivElement | null>(null);
  const previewsShown = useThreadPreviewsShown();
  const showPreviews = isMobile || previewsShown;
  const [menuOpen, setMenuOpen] = useState(false);
  const [openSubmenu, setOpenSubmenu] = useState<OpenSubmenu>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('nara_collapsed_groups');
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? new Set(parsed.filter((x): x is string => typeof x === 'string'))
        : new Set();
    } catch {
      return new Set();
    }
  });

  const scrollAnchorKeyRef = useRef<string | null>(null);
  const toggleGroupCollapsed = useCallback((groupKey: string) => {
    scrollAnchorKeyRef.current = `g:${groupKey}`;
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      try {
        localStorage.setItem('nara_collapsed_groups', JSON.stringify([...next]));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  }, []);

  const [collapsedLeads, setCollapsedLeads] = useState<Set<string>>(loadCollapsedOrcaLeads);
  // Workers slide in only under a Lead the user just opened, not on every list render.
  const [openedLeadId, setOpenedLeadId] = useState<string | null>(null);
  const toggleLeadCollapsed = useCallback((leadThreadId: string) => {
    scrollAnchorKeyRef.current = `t:${leadThreadId}`;
    setCollapsedLeads((prev) => {
      const next = new Set(prev);
      if (next.has(leadThreadId)) {
        next.delete(leadThreadId);
        setOpenedLeadId(leadThreadId);
      } else {
        next.add(leadThreadId);
        setOpenedLeadId(null);
      }
      saveCollapsedOrcaLeads(next);
      return next;
    });
  }, []);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  useDismissableLayer({
    enabled: menuOpen,
    refs: [filterWrapRef],
    ignoreDefaultPrevented: true,
    onDismiss: () => {
      setMenuOpen(false);
      setOpenSubmenu(null);
    },
  });

  const activeSearchOpen = isMobile ? Boolean(mobileChrome?.searchOpen) : searchOpen;
  const activeSearchQuery = isMobile ? (mobileChrome?.searchQuery ?? '') : searchQuery;
  const effectiveSearchQuery = activeSearchOpen ? activeSearchQuery : '';

  const resolveThreadTitle = useCallback(
    (thread: UnifiedThread) => formatThreadDisplayTitle(thread.title, t),
    [t],
  );
  const resolveWorkerName = useCallback(
    (worker: UnifiedThread, team: readonly UnifiedThread[]) => formatOrcaWorkerName(worker, team, t),
    [t],
  );

  const [timeCutoffTick, setTimeCutoffTick] = useState(0);

  // One shared cutoff timestamp across status pills, the visible list, and open filter submenus,
  // refreshed whenever inputs, status filter, submenu visibility, or a time-range expiry tick change.
  const filterNow = useMemo(
    () => Date.now(),
    [threads, filter, filters, effectiveSearchQuery, menuOpen, openSubmenu, timeCutoffTick],
  );

  // When a time-range filter (`6h`/`12h`/`24h`/`72h`) is active, wake once at the earliest
  // in-range thread's expiry so pill counts and list rows drop stale items silently while idle.
  useEffect(() => {
    const rangeMs = TIME_RANGE_OPTIONS.find((o) => o.value === filters.timeRange)?.ms ?? null;
    if (rangeMs == null) return;
    const cutoff = filterNow - rangeMs;
    let earliestTs = Number.POSITIVE_INFINITY;
    for (const th of threads) {
      const ts = getThreadRecencyTimestamp(th);
      if (ts >= cutoff && ts < earliestTs) {
        earliestTs = ts;
      }
    }
    if (!Number.isFinite(earliestTs)) return;
    const delayMs = Math.min(Math.max(1, earliestTs + rangeMs - filterNow + 1), 2_147_483_647);
    const timer = window.setTimeout(() => {
      setTimeCutoffTick((n) => n + 1);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [threads, filters.timeRange, filterNow]);

  useEffect(() => {
    let earliestSnoozeMs = Number.POSITIVE_INFINITY;
    for (const th of threads) {
      const untilMs = taskSnoozeUntil({
        snoozedUntil: th.snoozedUntil,
        snoozedAt: th.snoozedAt,
        userSendAt: th.userSendAt,
      });
      if (untilMs > filterNow && untilMs < earliestSnoozeMs) {
        earliestSnoozeMs = untilMs;
      }
    }
    if (!Number.isFinite(earliestSnoozeMs)) return;
    const delayMs = Math.min(Math.max(1, earliestSnoozeMs - Date.now()), 2_147_483_647);
    const refresh = () => setTimeCutoffTick((n) => n + 1);
    const timer = window.setTimeout(refresh, delayMs);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [threads, filterNow]);

  // Scope status pill counts (`Need you`, `Running`) to the same active filter/search slice
  // that `visibleThreads` filters from, so a pill's count always matches what clicking it shows.
  const taskById = useMemo(()=>new Map(buddyTasks?.map(task=>[task.thread.id,task])),[buddyTasks]);
  const baseFilteredThreads = useMemo(
    () => scopedBuddy ? threads :
      filterThreads(threads, {
        statusFilter: 'all',
        filters,
        searchQuery: effectiveSearchQuery,
        now: filterNow,
        resolveTitle: resolveThreadTitle,
        resolveWorkerName,
      }),
    [scopedBuddy, threads, filters, effectiveSearchQuery, filterNow, resolveThreadTitle, resolveWorkerName],
  );

  const needsYouCount = useMemo(
    () => baseFilteredThreads.filter((th) => th.needsYou).length,
    [baseFilteredThreads],
  );
  const runningCount = useMemo(
    () => baseFilteredThreads.filter((th) => th.running).length,
    [baseFilteredThreads],
  );

  const visibleThreads = useMemo(() => {
    if (filter === 'needs_you') return baseFilteredThreads.filter((th) => th.needsYou);
    if (filter === 'running') return baseFilteredThreads.filter((th) => th.running);
    return baseFilteredThreads;
  }, [baseFilteredThreads, filter]);

  const hasSearchQuery = effectiveSearchQuery.trim().length > 0;
  const showFullTextSearch = hasSearchQuery && Boolean(onSelectSearchResult);
  const handleFirstSearchResultChange = useCallback(
    (first: SearchResultNavigationTarget | null) => {
      firstSearchResultRef.current = first;
    },
    [],
  );
  const projectFacets = useMemo(() => {
    if (!menuOpen || openSubmenu !== 'project') return [];
    const matching = filterThreads(threads, {
      statusFilter: filter,
      filters: { ...filters, project: 'all' },
      searchQuery: effectiveSearchQuery,
      now: filterNow,
      resolveTitle: resolveThreadTitle,
      resolveWorkerName,
    });
    const facets = listProjectFacets(
      matching,
      hasSearchQuery ? { includeArchivedWorkers: true } : undefined,
    );
    if (filters.project !== 'all' && !facets.some((proj) => proj.key === filters.project)) {
      const selected = listProjectFacets(threads).find((proj) => proj.key === filters.project);
      const zeroEntry = {
        key: filters.project,
        label:
          selected?.label ?? (filters.project === NO_PROJECT_KEY ? 'No Project' : filters.project),
        count: 0,
        fullPath: selected?.fullPath ?? null,
      };
      const noProjectIdx =
        filters.project === NO_PROJECT_KEY
          ? -1
          : facets.findIndex((proj) => proj.key === NO_PROJECT_KEY);
      if (noProjectIdx >= 0) {
        facets.splice(noProjectIdx, 0, zeroEntry);
      } else {
        facets.push(zeroEntry);
      }
    }
    return facets;
  }, [menuOpen, openSubmenu, threads, filter, filters, effectiveSearchQuery, hasSearchQuery, filterNow, resolveThreadTitle, resolveWorkerName]);

  const waitingCounts = useMemo(() => {
    if (!menuOpen || openSubmenu !== 'waiting') {
      return { anything: 0, user: 0, schedule: 0 };
    }
    return countWaitingOnFacets(
      filterThreads(threads, {
        statusFilter: filter,
        filters: { ...filters, waitingOn: 'all' },
        searchQuery: effectiveSearchQuery,
        now: filterNow,
        resolveTitle: resolveThreadTitle,
        resolveWorkerName,
      }),
      filterNow,
    );
  }, [menuOpen, openSubmenu, threads, filter, filters, effectiveSearchQuery, filterNow, resolveThreadTitle, resolveWorkerName]);

  const pinnedThreads = useMemo(
    () => (statusMode === 'active' ? visibleThreads.filter((th) => th.pinned) : []),
    [statusMode, visibleThreads],
  );

  const unpinnedThreads = useMemo(
    () =>
      statusMode === 'active' && pinnedThreads.length > 0
        ? visibleThreads.filter((th) => !th.pinned)
        : visibleThreads,
    [statusMode, pinnedThreads.length, visibleThreads],
  );

  const groupedThreads = useMemo(
    () =>
      filters.groupByProject
        ? groupThreadsByProject(
            unpinnedThreads,
            projectOrders,
            hasSearchQuery ? { includeArchivedWorkers: true } : undefined,
          )
        : [],
    [unpinnedThreads, filters.groupByProject, projectOrders, hasSearchQuery],
  );

  const scrollLayoutKey = useMemo(() => {
    const rowKeys = (list: UnifiedThread[]) =>
      list.map((th) => `${th.id}(${(th.orcaWorkers ?? []).map((worker) => worker.id).join()})`).join();
    return [
      statusMode,
      rowKeys(pinnedThreads),
      filters.groupByProject
        ? groupedThreads.map((group) => `${group.key}:${rowKeys(group.threads)}`).join(';')
        : rowKeys(unpinnedThreads),
      [...collapsedGroups].join(),
      [...collapsedLeads].join(),
    ].join('|');
  }, [statusMode, pinnedThreads, filters.groupByProject, groupedThreads, unpinnedThreads, collapsedGroups, collapsedLeads]);
  const scrollAnchor = useSidebarScrollAnchor(threadListRef, scrollLayoutKey, scrollAnchorKeyRef);

  const firstDisplayedThread = useMemo(() => {
    if (pinnedThreads.length > 0 && !collapsedGroups.has('section:pinned')) {
      return pinnedThreads[0] ?? null;
    }
    if (filters.groupByProject) {
      for (const group of groupedThreads) {
        if (!collapsedGroups.has(`project:${group.key}`) && group.threads[0]) {
          return group.threads[0];
        }
      }
      return null;
    }
    const flatKey = statusMode === 'archived' ? 'section:archived' : 'section:threads';
    if (collapsedGroups.has(flatKey)) return null;
    return unpinnedThreads[0] ?? null;
  }, [
    pinnedThreads,
    filters.groupByProject,
    groupedThreads,
    collapsedGroups,
    statusMode,
    unpinnedThreads,
  ]);

  const displayedTopLevelThreads = useMemo(
    () =>
      listDisplayedTopLevelThreads({
        pinnedThreads,
        unpinnedThreads,
        projectGroups: filters.groupByProject ? groupedThreads : null,
        collapsedGroups,
        statusMode,
      }),
    [pinnedThreads, filters.groupByProject, groupedThreads, collapsedGroups, statusMode, unpinnedThreads],
  );

  const pendingCreationRef = useRef(isThreadPendingCreation);
  pendingCreationRef.current = isThreadPendingCreation;
  const isTaskSelectable = useCallback((thread: UnifiedThread) => {
    if (pendingCreationRef.current?.(thread.id)) return false;
    const caps = resolveThreadMenuCapabilities(thread);
    return caps.canArchive || caps.canUnarchive;
  }, []);
  const pointerRow = usePointerRow();
  const selection = useSidebarTaskSelection({
    listed: displayedTopLevelThreads,
    isSelectable: isTaskSelectable,
    enabled: Boolean(bulk) && !showFullTextSearch,
    resetKey: `${statusMode}:${scopedBuddy?.id ?? ''}`,
  });

  const displayedThreadIds = useMemo(() => {
    const ids: string[] = [];
    for (const th of displayedTopLevelThreads) {
      ids.push(th.id);
      if (!onSelectWorker || collapsedLeads.has(th.id)) continue;
      for (const worker of th.orcaWorkers ?? []) ids.push(workerRowKey(th.id, worker.sessionId));
    }
    return ids;
  }, [displayedTopLevelThreads, collapsedLeads, onSelectWorker]);

  const numberTargets = useRef({ displayedTopLevelThreads, onSelectThread });
  numberTargets.current = { displayedTopLevelThreads, onSelectThread };
  const numberTargetBuddyId = scopedBuddy?.id ?? null;
  useLayoutEffect(
    () =>
      publishNumberTargets(
        'task',
        showFullTextSearch
          ? []
          : displayedTopLevelThreads.map((th) => ({ threadId: th.id, buddyId: numberTargetBuddyId })),
        ({ threadId }) => {
          const latest = numberTargets.current;
          const thread = latest.displayedTopLevelThreads.find((th) => th.id === threadId);
          if (thread) latest.onSelectThread(thread);
        },
      ),
    [displayedTopLevelThreads, numberTargetBuddyId, showFullTextSearch],
  );

  useLayoutEffect(() => {
    if (!displayedThreadIdsRef) return;
    displayedThreadIdsRef.current = displayedThreadIds;
    return () => {
      if (displayedThreadIdsRef.current === displayedThreadIds) displayedThreadIdsRef.current = null;
    };
  }, [displayedThreadIdsRef, displayedThreadIds]);

  const filtersActive = hasActiveFilters(filters);
  const filterBadge = useMemo(() => {
    const activeLabels: Array<{ kind: 'project' | 'time' | 'waiting'; label: string }> = [];
    if (filters.project !== 'all') {
      activeLabels.push({
        kind: 'project',
        label: filters.project === NO_PROJECT_KEY ? t('threads.filter.noProject') : filters.project,
      });
    }
    if (filters.timeRange !== 'all') {
      activeLabels.push({
        kind: 'time',
        label: t(TIME_RANGE_SHORT_KEYS[filters.timeRange]),
      });
    }
    if (filters.waitingOn !== 'all') {
      activeLabels.push({
        kind: 'waiting',
        label: t(WAITING_ON_LABEL_KEYS[filters.waitingOn]),
      });
    }
    if (activeLabels.length === 0) return { active: false as const, kind: null, label: '' };
    if (activeLabels.length === 1) return { active: true as const, ...activeLabels[0]! };
    return {
      active: true as const,
      kind: 'multi' as const,
      label: `${activeLabels[0]!.label} +${activeLabels.length - 1}`,
    };
  }, [filters, t]);

  const selectedProjectLabel =
    filters.project === 'all'
      ? t('threads.filter.allProjects')
      : filters.project === NO_PROJECT_KEY
        ? t('threads.filter.noProject')
        : filters.project;

  const updateFilters = (patch: Partial<ThreadFiltersState>, closeMenu = false) => {
    onFiltersChange({ ...filters, ...patch }, patch);
    if (closeMenu) {
      setMenuOpen(false);
      setOpenSubmenu(null);
    }
  };

  const renderWorkerRow = (lead: UnifiedThread, worker: UnifiedThread) => {
    const active = worker.id === selectedThreadId;
    const unreachable =
      worker.orcaWorkerState === 'unreachable' ||
      resolvePresence(worker.executorId, worker.executorOnline) === 'offline';
    const iconClass = [
      'nara-thread-icon-wrap',
      worker.running && !unreachable ? 'running' : '',
      worker.needsYou ? 'needs-you' : '',
      unreachable ? 'offline' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const displayTitle = resolveWorkerName(worker, lead.orcaWorkers ?? []);
    hoverEntries.set(worker.id, { thread: worker, displayTitle });
    return (
      <div
        key={worker.id}
        role="listitem"
        data-scroll-key={`t:${worker.id}`}
        className="nara-thread-row-wrap nara-thread-child-wrap"
        onPointerEnter={(e) => {
          onRowPointerEnter(e, worker.id);
          if (e.pointerType === 'mouse') prefetchIntent.schedule(worker);
        }}
        onPointerLeave={() => {
          dismissHover();
          prefetchIntent.cancel();
        }}
        onPointerDown={dismissHover}
      >
        <a
          {...threadRowLinkProps(
            threadRowHref(lead, { workerId: worker.sessionId, statusMode }),
            () => onSelectWorker?.(lead, worker),
          )}
          className={`nara-thread-row ${active ? 'active' : ''} ${worker.needsYou ? 'needs-you' : ''}`}
          aria-current={active ? 'true' : undefined}
          onPointerDown={(e) => {
            if (e.button === 0) prefetchIntent.now(worker);
          }}
          onFocus={() => prefetchIntent.schedule(worker)}
          onBlur={prefetchIntent.cancel}
          title={isMobile ? displayTitle : undefined}
        >
          <div className={iconClass}>
            {unreachable ? (
              <WifiOff size={12} strokeWidth={1.85} />
            ) : (
              <ThreadCrystal running={worker.running} />
            )}
            {worker.orcaWorkerState === 'error' ? (
              <span className="nara-thread-badge-dot failed" />
            ) : worker.orcaWorkerState === 'done' && !active ? (
              <span className="nara-thread-badge-dot done" />
            ) : null}
          </div>
          <div className="nara-thread-body">
            <div className="nara-thread-title-row">
              <div className="nara-thread-title">{displayTitle}</div>
              <OutboxMark ids={[worker.id]} />
            </div>
            {showPreviews && worker.preview && <div className="nara-thread-preview">{worker.preview}</div>}
          </div>
        </a>
      </div>
    );
  };

  const renderThreadRow = (thread: UnifiedThread) => {
    const workers = onSelectWorker ? (thread.orcaWorkers ?? []) : [];
    const hasTree = workers.length > 0;
    const treeCollapsed = hasTree && collapsedLeads.has(thread.id);
    const active =
      thread.id === selectedThreadId ||
      (treeCollapsed && workers.some((worker) => worker.id === selectedThreadId));
    const rowRunning = hasTree && !treeCollapsed && thread.orcaLeadOwn ? thread.orcaLeadOwn.running : thread.running;
    const rowOffline = resolvePresence(thread.executorId, thread.executorOnline) === 'offline';
    const task = taskById.get(thread.id);
    const rowNeedsYou = thread.needsYou;
    const taskStatus = task?.status === 'pending' ? task.unreadDone ? t('buddy.tasks.status.unreadDone') : null : task ? t(`buddy.tasks.status.${task.status}` as MessageKey) : null;
    const workersLabel = t('orca.sidebar.collabBadge', { count: workers.length });
    const withWorkers = (row: ReactNode) =>
      hasTree ? (
        <div
          key={thread.id}
          role="listitem"
          className={`nara-thread-tree ${showPreviews && thread.preview ? 'lead-has-preview' : ''}`}
        >
          {row}
          {!treeCollapsed && (
            <div
              role="list"
              aria-label={workersLabel}
              className={`nara-thread-children ${openedLeadId === thread.id ? 'is-entering' : ''}`}
            >
              {workers.map((worker) => renderWorkerRow(thread, worker))}
            </div>
          )}
        </div>
      ) : (
        row
      );
    const isRenaming = renamingThreadId === thread.id;
    const isContextOpen = contextMenuThreadId === thread.id;
    const effectiveWaitingOn = resolveEffectiveWaitingOn(thread, filterNow);
    const isSnoozed =
      taskSnoozeUntil({
        snoozedUntil: thread.snoozedUntil,
        snoozedAt: thread.snoozedAt,
        userSendAt: thread.userSendAt,
      }) > filterNow;
    const associatedSchedules = scheduleIndex ? getSchedulesForThread(thread, scheduleIndex) : [];
    const primarySchedule = associatedSchedules[0] ?? null;
    const hasPausedOnlySchedule =
      associatedSchedules.length > 0 && associatedSchedules.every((s) => s.status !== 'active');
    const hasScheduleFailed = associatedSchedules.some((s) => s.unreadFailedCount > 0);
    const isScheduledRow =
      associatedSchedules.length > 0 || Boolean(thread.isAutomationThread) || effectiveWaitingOn === 'schedule';
    const creatorBuddy = buddyOwnerResolver.resolveCreatorBuddy(thread);
    const createdByLabel = creatorBuddy
      ? t('threads.createdByBuddy', { name: creatorBuddy.name })
      : undefined;
    const buddyDotState = creatorBuddy
      ? rowRunning && !rowOffline
        ? 'running'
        : rowNeedsYou
          ? 'needs-you'
          : null
      : null;
    const iconClass = [
      'nara-thread-icon-wrap',
      creatorBuddy ? 'has-buddy-avatar' : '',
      rowRunning ? 'running' : '',
      rowNeedsYou ? 'needs-you' : '',
      rowOffline ? 'offline' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const rowIcon = (
      <div
        className={iconClass}
        role={creatorBuddy ? 'img' : undefined}
        aria-label={createdByLabel}
      >
        {creatorBuddy ? (
          <>
            <BuddyAvatar buddy={creatorBuddy} size={16} />
            {buddyDotState && (
              <span className={`nara-thread-avatar-dot ${buddyDotState}`} aria-hidden="true" />
            )}
          </>
        ) : (
          <ThreadCrystal running={rowRunning} />
        )}
        {hasScheduleFailed && !rowNeedsYou && (
          <span className="nara-thread-badge-dot failed" aria-hidden="true" />
        )}
      </div>
    );
    const displayTitle = formatThreadDisplayTitle(thread.title, t);
    const baseTooltip = rowOffline
      ? t('threads.offlineTooltip', { title: displayTitle, device: thread.executorName })
      : displayTitle;
    if (isRenaming) {
      return withWorkers(
        <div
          key={thread.id}
          role={hasTree ? undefined : 'listitem'}
          data-scroll-key={`t:${thread.id}`}
          className={`nara-thread-row editing ${active ? 'active' : ''}`}
        >
          {rowIcon}
        {taskStatus && <span className="nara-sr-only">{taskStatus}</span>}
          <div className="nara-thread-body">
            <InlineThreadRename
              thread={thread}
              initialTitle={thread.title}
              onCommit={(nextTitle) => onCommitRenameThread?.(thread, nextTitle)}
              onCancel={() => onCancelRenameThread?.()}
              onError={onRenameError}
            />
          </div>
        </div>,
      );
    }

    const getScheduleHint = primarySchedule
      ? () => {
          const cadence = formatScheduleCadence(
            primarySchedule,
            t as (k: string, p?: Record<string, string | number>) => string,
            locale,
          );
          const nextRel =
            primarySchedule.status === 'active' && !primarySchedule.manual
              ? formatRelativeScheduleTime(
                  primarySchedule.nextFireAt,
                  t as (k: string, p?: Record<string, string | number>) => string,
                )
              : null;
          return nextRel
            ? t('automations.thread.rowTooltipNext', {
                name: primarySchedule.name,
                cadence,
                next: nextRel,
              })
            : t('automations.thread.rowTooltip', {
                name: primarySchedule.name,
                cadence,
              });
        }
      : undefined;
    const scheduleHint = isMobile && getScheduleHint ? getScheduleHint() : '';
    const tooltip = [baseTooltip, createdByLabel, scheduleHint].filter(Boolean).join('\n');
    const caps = resolveThreadMenuCapabilities(thread);
    const picking = selection.active && isTaskSelectable(thread);
    const picked = picking && selection.has(thread.id);
    const archiveAction =
      !isMobile &&
      !selection.active &&
      onArchiveToggleThread &&
      !caps.writesBlocked &&
      !isThreadPendingCreation?.(thread.id)
        ? caps.canUnarchive
          ? 'unarchive'
          : caps.canArchive
            ? 'archive'
            : null
        : null;
    const archiveBlocked = archiveAction === 'archive' && (thread.running || Boolean(task?.isRunning));
    const archiveLabel = archiveBlocked
      ? t('threadMenu.archiveRunningBlocked')
      : t(archiveAction === 'unarchive' ? 'threadMenu.unarchive' : 'threadMenu.archive');
    hoverEntries.set(thread.id, { thread, displayTitle, creatorBuddy, getScheduleHint });
    const row = (
      <div
        key={thread.id}
        role={hasTree ? undefined : 'listitem'}
        data-scroll-key={`t:${thread.id}`}
        className={`nara-thread-row-wrap ${archiveAction ? 'has-action' : ''} ${hasTree ? 'has-tree' : ''}`}
        onPointerEnter={(e) => {
          onRowPointerEnter(e, thread.id);
          if (e.pointerType === 'mouse') prefetchIntent.schedule(thread);
        }}
        onPointerLeave={() => {
          dismissHover();
          prefetchIntent.cancel();
        }}
        onPointerDown={dismissHover}
        onPointerMove={(e) => pointerRow.note(e, thread.id)}
        onContextMenu={(e) => {
          if (!onThreadContextMenu) return;
          e.preventDefault();
          e.stopPropagation();
          onThreadContextMenu(thread, resolveContextMenuAnchor(e));
        }}
      >
      <a
        {...selection.wrapRow(thread, threadRowLinkProps(
          isThreadPendingCreation?.(thread.id) ? null : threadRowHref(thread, { buddyId:scopedBuddy?.id,statusMode, tabId: rememberedTabId?.(thread) }),
          () => onSelectThread(thread),
        ))}
        className={`nara-thread-row ${active ? 'active' : ''} ${rowNeedsYou ? 'needs-you' : ''} ${isContextOpen ? 'context-open' : ''} ${picking ? 'is-picking' : ''} ${picked ? 'is-picked' : ''}`}
        aria-current={active ? 'true' : undefined}
        {...(picking ? { role: 'checkbox', 'aria-checked': picked } : {})}
        onMouseDown={(e) => {
          if (bulk && e.shiftKey) e.preventDefault();
        }}
        onPointerDown={(e) => {
          if (e.button === 0) prefetchIntent.now(thread);
        }}
        onFocus={() => prefetchIntent.schedule(thread)}
        onBlur={prefetchIntent.cancel}
        onDoubleClick={(e) => {
          if (isMobile || picking || !thread.executorOnline || !onStartRenameThread) return;
          e.stopPropagation();
          onStartRenameThread(thread);
        }}
        title={isMobile ? tooltip : undefined}
      >
        {picking ? (
          <span className="nara-thread-icon-wrap" aria-hidden="true">
            <span className={`nara-pick-box${picked ? ' is-on' : ''}`}>
              {picked && <Check size={11} strokeWidth={2.8} />}
            </span>
          </span>
        ) : (
          rowIcon
        )}
        {taskStatus && <span className="nara-sr-only">{taskStatus}</span>}
        <div className="nara-thread-body">
          <div className="nara-thread-title-row">
            <div className="nara-thread-title" data-tag-color={threadTitleTagColor(thread.tags)}>
              {displayTitle}
            </div>
            <ThreadTagDots tags={thread.tags} />
            {thread.orcaRole === 'lead' && !hasTree && (
              <span className="nara-thread-meta-icon orca" title={t('orca.panel.title')}>
                <Users size={11} strokeWidth={1.9} />
              </span>
            )}
            {isScheduledRow && !isSnoozed && <ScheduleClock paused={hasPausedOnlySchedule} />}
            {isSnoozed && (
              <span className="nara-thread-meta-icon" title={t('threadMenu.snooze.title')}>
                <Clock size={11} strokeWidth={1.85} />
              </span>
            )}
            <OutboxMark
              ids={treeCollapsed ? [thread.id, ...workers.map((worker) => worker.id)] : [thread.id]}
            />
            <ThreadPrMark
              threadId={thread.id}
              online={thread.executorOnline && !isThreadPendingCreation?.(thread.id)}
            />
            {!hasTree && <ThreadAge at={getThreadRecencyTimestamp(thread)} />}
          </div>
          {showPreviews && thread.preview && <div className="nara-thread-preview">{thread.preview}</div>}
        </div>
      </a>
      {archiveAction && (
        <button
          type="button"
          className="nara-thread-row-action"
          tabIndex={-1}
          disabled={archiveBlocked}
          title={archiveLabel}
          aria-label={archiveLabel}
          onClick={(event) => {
            dismissHover();
            if (pointerRow.slidUnder(event, thread.id)) return;
            onArchiveToggleThread?.(thread);
          }}
        >
          {archiveAction === 'unarchive' ? <ArchiveRestore size={14} /> : <Archive size={14} />}
        </button>
      )}
      {hasTree && (
        <button
          type="button"
          className={`nara-thread-tree-toggle ${treeCollapsed ? 'collapsed' : ''}`}
          aria-expanded={!treeCollapsed}
          title={workersLabel}
          aria-label={workersLabel}
          onClick={() => {
            dismissHover();
            toggleLeadCollapsed(thread.id);
          }}
        >
          <span className="nara-thread-tree-count">{workers.length}</span>
          <ChevronDown size={12} strokeWidth={1.9} aria-hidden="true" />
        </button>
      )}
      </div>
    );
    return withWorkers(row);
  };


  const waitingOptions: Array<{ value: WaitingOnFilter; label: string; count?: number }> = [
    { value: 'all', label: t(WAITING_ON_LABEL_KEYS.all) },
    { value: 'anything', label: t(WAITING_ON_LABEL_KEYS.anything), count: waitingCounts.anything },
    { value: 'user', label: t(WAITING_ON_LABEL_KEYS.user), count: waitingCounts.user },
    { value: 'schedule', label: t(WAITING_ON_LABEL_KEYS.schedule), count: waitingCounts.schedule },
  ];

  const needYouLabel = t('threads.needYou');
  const runningLabel = t('threads.running');
  const statusPillsScroll = useHorizontalScrollStrip<HTMLDivElement>(
    `${scopedBuddy?.id}:${needsYouCount}:${runningCount}:${filterBadge.active ? filterBadge.label : ''}:${needYouLabel}:${runningLabel}:${isMobile}`,
  );

  const hideSidebarLabel = t('nav.hideSidebar', { shortcut: shortcuts.toggleSidebar });
  const searchThreadsLabel = t('threads.search', { shortcut: shortcuts.searchThreads });
  return (
    <aside className={`nara-sidebar ${isMobile ? 'is-mobile' : ''}`} aria-label={t('threads.title')}>
      {isMobile && mobileChrome ? (
        <MobileDrawerHeader {...mobileChrome} title={t('threads.title')} />
      ) : desktopChrome ? (
        <DesktopSidebarHeader
          chrome={desktopChrome}
          searchOpen={searchOpen}
          searchLabel={searchThreadsLabel}
          onToggleSearch={onToggleSearch}
        />
      ) : (
        <div className="nara-sidebar-top">
          <button
            type="button"
            className="nara-icon-btn"
            onClick={onToggleSidebar}
            title={hideSidebarLabel}
            aria-label={hideSidebarLabel}
          >
            <PanelLeftClose size={16} />
          </button>

          <div className="nara-sidebar-top-right">
            <button
              type="button"
              className={`nara-icon-btn ${searchOpen ? 'active' : ''}`}
              onClick={onToggleSearch}
              title={searchThreadsLabel}
              aria-label={searchThreadsLabel}
            >
              <Search size={15} />
            </button>
          </div>
        </div>
      )}

      {!isMobile && searchOpen && (
        <div className="nara-search-wrap">
          <div className="nara-search-row">
            <div className="nara-search-box" style={{ flex: 1 }}>
              <Search size={13} className="nara-search-icon" />
              <input
                ref={searchInputRef}
                className="nara-search-input"
                placeholder={
                  onSelectSearchResult ? t('search.placeholder') : t('threads.searchPlaceholder')
                }
                value={searchQuery}
                onChange={(e) => onSearchChange(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (searchQuery) {
                      onSearchChange('');
                    } else {
                      onCloseSearch();
                    }
                  } else if (e.key === 'Enter') {
                    if (showFullTextSearch && firstSearchResultRef.current && onSelectSearchResult) {
                      e.preventDefault();
                      onSelectSearchResult(firstSearchResultRef.current);
                    } else if (!showFullTextSearch && firstDisplayedThread) {
                      e.preventDefault();
                      onSelectThread(firstDisplayedThread);
                    }
                  } else if (
                    e.key === 'ArrowDown' &&
                    !e.metaKey &&
                    !e.ctrlKey &&
                    !e.altKey &&
                    !e.shiftKey
                  ) {
                    const focused = showFullTextSearch
                      ? focusFirstConversationSearchItem(searchResultsRef.current)
                      : focusFirstThreadListRow(threadListRef.current);
                    if (focused) {
                      e.preventDefault();
                    }
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="nara-icon-btn"
                  style={{ position: 'absolute', right: 2, width: 24, height: 24 }}
                  onClick={() => onSearchChange('')}
                  aria-label={t('threads.clearSearch')}
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="nara-icon-btn nara-search-close-btn"
              onClick={onCloseSearch}
              title={t('threads.closeSearch')}
              aria-label={t('threads.closeSearch')}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {buddyStrip}
      {showFullTextSearch && onSelectSearchResult && (
        <SidebarConversationSearch
          query={effectiveSearchQuery}
          authScopeKey={authScopeKey}
          runners={runners ?? []}
          threads={threads}
          statusMode={statusMode}
          selectedThreadId={selectedThreadId}
          resultsListRef={searchResultsRef}
          onFirstResultChange={handleFirstSearchResultChange}
          onSelectResult={onSelectSearchResult}
          onEscapeFromList={() => {
            if (activeSearchQuery) {
              if (isMobile && mobileChrome) {
                mobileChrome.onSearchChange('');
              } else {
                onSearchChange('');
              }
              searchInputRef.current?.focus();
            } else if (isMobile && mobileChrome) {
              mobileChrome.onCloseSearch();
            } else {
              onCloseSearch();
            }
          }}
        />
      )}

      {selection.active && bulk && (
        <BulkTaskBar
          selected={selection.selected}
          selectableCount={selection.selectableCount}
          archivedList={statusMode === 'archived'}
          progress={bulk.progress}
          onSelectAll={selection.toggleAll}
          onClose={taskSelection.stop}
          onRun={(action) => void bulk.run(action, selection.selected, selectedThreadId)}
        />
      )}
      <div className="nara-status-strip" hidden={showFullTextSearch || (selection.active && Boolean(bulk))}>
        <div
          ref={statusPillsScroll.ref}
          className={`nara-status-pills ${statusPillsScroll.edgeClassName}`.trim()}
          onScroll={statusPillsScroll.onScroll}
        >
          <button
            type="button"
            className={`nara-status-btn ${filter === 'needs_you' ? 'active' : ''}`}
            onClick={() => onFilterChange(filter === 'needs_you' ? 'all' : 'needs_you')}
            title={t('threads.needYouTooltip')}
            aria-pressed={filter === 'needs_you'}
          >
            <span className="nara-status-count">{needsYouCount}</span>
            <span>{needYouLabel}</span>
            {needsYouCount > 0 && <span className="nara-needs-dot" />}
          </button>

          <button
            type="button"
            className={`nara-status-btn ${filter === 'running' ? 'active' : ''}`}
            onClick={() => onFilterChange(filter === 'running' ? 'all' : 'running')}
            title={t('threads.runningTooltip')}
            aria-pressed={filter === 'running'}
          >
            <span className="nara-status-count">{runningCount}</span>
            <span>{runningLabel}</span>
            {runningCount > 0 && <span className="nara-running-dot" />}
          </button>
        </div>
        {onOpenConversation && (
          <UnsentButton
            currentId={activeConversationId ?? selectedThreadId}
            onOpen={onOpenConversation}
          />
        )}
        {scopedBuddy && (
          <button
            type="button"
            className="nara-status-btn nara-status-scope active"
            aria-pressed="true"
            data-buddy-exit
            aria-label={t('buddy.strip.all')}
            title={t('buddy.strip.all')}
            onClick={onClearBuddy}
          >
            <BuddyAvatar buddy={scopedBuddy} size={15} />
            {visibleThreads.length}
            <X size={12} />
          </button>
        )}

        {/* Amp Filters button & popover */}
        <div className="nara-filter-wrap" hidden={!!scopedBuddy} ref={filterWrapRef}>
          <button
            type="button"
            className={`nara-filter-trigger ${filterBadge.active ? 'has-active' : ''} ${menuOpen ? 'open' : ''}`}
            onClick={() => {
              setMenuOpen((v) => !v);
              setOpenSubmenu(null);
            }}
            aria-label={t('threads.filters')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={t('threads.filters')}
          >
            <ListFilter size={14} />
            {filterBadge.active && (
              <>
                {filterBadge.kind === 'project' && <FolderClosed size={12} />}
                {filterBadge.kind === 'time' && <Clock size={12} />}
                <span className="nara-filter-badge-label">{filterBadge.label}</span>
              </>
            )}
          </button>

          {menuOpen && (
            <div className="nara-filter-menu" role="menu" aria-label={t('threads.filterMenu')}>
              {/* 1. Time Range */}
              <div
                className="nara-filter-sub-anchor"
                onMouseEnter={() => {
                  if (!isMobile) setOpenSubmenu('time');
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={`nara-filter-row ${openSubmenu === 'time' ? 'highlighted' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'time' ? null : 'time'))}
                >
                  <span className="nara-filter-row-label">{t('threads.filter.timeRange')}</span>
                  <span className="nara-filter-row-value">
                    <span>{t(TIME_RANGE_LABEL_KEYS[filters.timeRange])}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>

                {openSubmenu === 'time' && (
                  <div className="nara-filter-submenu" role="menu" aria-label={t('threads.filter.timeRange')}>
                    {TIME_RANGE_OPTIONS.map((opt, idx) => (
                      <div key={opt.value}>
                        {idx === 1 && <div className="nara-filter-divider" />}
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={filters.timeRange === opt.value}
                          className="nara-filter-sub-row"
                          onClick={() => updateFilters({ timeRange: opt.value }, true)}
                        >
                          <span className="nara-filter-radio-slot">
                            {filters.timeRange === opt.value && <span className="nara-filter-radio-dot" />}
                          </span>
                          <span className="nara-filter-sub-text">{t(TIME_RANGE_LABEL_KEYS[opt.value])}</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 2. Project */}
              <div
                className="nara-filter-sub-anchor"
                onMouseEnter={() => {
                  if (!isMobile) setOpenSubmenu('project');
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={`nara-filter-row ${openSubmenu === 'project' ? 'highlighted' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'project' ? null : 'project'))}
                >
                  <span className="nara-filter-row-label">{t('threads.filter.project')}</span>
                  <span className="nara-filter-row-value">
                    <span className="nara-filter-value-truncate">{selectedProjectLabel}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>

                {openSubmenu === 'project' && (
                  <div className="nara-filter-submenu nara-filter-submenu-projects" role="menu" aria-label={t('threads.filter.project')}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={filters.project === 'all'}
                      className="nara-filter-sub-row"
                      onClick={() => updateFilters({ project: 'all' }, true)}
                    >
                      <span className="nara-filter-radio-slot">
                        {filters.project === 'all' && <span className="nara-filter-radio-dot" />}
                      </span>
                      <span className="nara-filter-sub-text">{t('threads.filter.allProjects')}</span>
                    </button>

                    {projectFacets.length > 0 && <div className="nara-filter-divider" />}

                    {projectFacets.map((proj) => {
                      const projLabel = proj.key === NO_PROJECT_KEY ? t('threads.filter.noProject') : proj.label;
                      return (
                        <button
                          key={proj.key}
                          type="button"
                          role="menuitemradio"
                          aria-checked={filters.project === proj.key}
                          className="nara-filter-sub-row"
                          title={proj.fullPath ?? projLabel}
                          onClick={() => updateFilters({ project: proj.key }, true)}
                        >
                          <span className="nara-filter-radio-slot">
                            {filters.project === proj.key ? (
                              <span className="nara-filter-radio-dot" />
                            ) : (
                              <FolderClosed size={13} className="nara-filter-folder-icon" />
                            )}
                          </span>
                          <span className="nara-filter-sub-text">{projLabel}</span>
                          <span className="nara-filter-sub-count">{proj.count}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 3. Waiting On */}
              <div
                className="nara-filter-sub-anchor"
                onMouseEnter={() => {
                  if (!isMobile) setOpenSubmenu('waiting');
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={`nara-filter-row ${openSubmenu === 'waiting' ? 'highlighted' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'waiting' ? null : 'waiting'))}
                >
                  <span className="nara-filter-row-label">{t('threads.filter.waitingOn')}</span>
                  <span className="nara-filter-row-value">
                    <span>{t(WAITING_ON_LABEL_KEYS[filters.waitingOn])}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>

                {openSubmenu === 'waiting' && (
                  <div className="nara-filter-submenu" role="menu" aria-label={t('threads.filter.waitingOn')}>
                    {waitingOptions.map((opt, idx) => (
                      <div key={opt.value}>
                        {idx === 1 && <div className="nara-filter-divider" />}
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={filters.waitingOn === opt.value}
                          className="nara-filter-sub-row"
                          onClick={() => updateFilters({ waitingOn: opt.value }, true)}
                        >
                          <span className="nara-filter-radio-slot">
                            {filters.waitingOn === opt.value && <span className="nara-filter-radio-dot" />}
                          </span>
                          <span className="nara-filter-sub-text">{opt.label}</span>
                          {opt.count !== undefined && (
                            <span className="nara-filter-sub-count">{opt.count}</span>
                          )}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 4. Group by Project checkbox */}
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={filters.groupByProject}
                className="nara-filter-row nara-filter-check-row"
                onMouseEnter={() => setOpenSubmenu(null)}
                onClick={() => updateFilters({ groupByProject: !filters.groupByProject })}
              >
                <span className={`nara-filter-checkbox ${filters.groupByProject ? 'checked' : ''}`}>
                  {filters.groupByProject && <Check size={11} strokeWidth={2.6} />}
                </span>
                <span className="nara-filter-row-label">{t('threads.filter.groupByProject')}</span>
              </button>

              {!isMobile && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={previewsShown}
                  className="nara-filter-row nara-filter-check-row"
                  onMouseEnter={() => setOpenSubmenu(null)}
                  onClick={() => setThreadPreviewsShown(!previewsShown)}
                >
                  <span className={`nara-filter-checkbox ${previewsShown ? 'checked' : ''}`}>
                    {previewsShown && <Check size={11} strokeWidth={2.6} />}
                  </span>
                  <span className="nara-filter-row-label">{t('threads.filter.showPreviews')}</span>
                </button>
              )}

              {bulk && selection.selectableCount > 0 && (
                <button
                  type="button"
                  role="menuitem"
                  className="nara-filter-row nara-filter-check-row"
                  onMouseEnter={() => setOpenSubmenu(null)}
                  onClick={() => {
                    setMenuOpen(false);
                    taskSelection.start();
                  }}
                >
                  <ListChecks size={14} className="nara-filter-row-glyph" aria-hidden="true" />
                  <span className="nara-filter-row-label">{t('taskBulk.select')}</span>
                </button>
              )}

              {/* 5. Clear Filters */}
              {filtersActive && (
                <>
                  <div className="nara-filter-divider" />
                  <button
                    type="button"
                    role="menuitem"
                    className="nara-filter-row nara-filter-clear-row"
                    onMouseEnter={() => setOpenSubmenu(null)}
                    onClick={() =>
                      updateFilters(
                        {
                          timeRange: DEFAULT_THREAD_FILTERS.timeRange,
                          project: DEFAULT_THREAD_FILTERS.project,
                          waitingOn: DEFAULT_THREAD_FILTERS.waitingOn,
                        },
                        true,
                      )
                    }
                  >
                    <span className="nara-filter-row-label">{t('threads.filter.clearFilters')}</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Thread list: optional Pinned group + Grouped by Project or flat unified Threads */}
      <div
        ref={threadListRef}
        tabIndex={-1}
        className="nara-thread-list"
        role="list"
        hidden={showFullTextSearch}
        onScroll={() => {
          dismissHover();
          projectActionTooltip.dismiss();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
        }}
        onKeyDown={(e) => {
          if (contextMenuThreadId) return;
          handleThreadListKeyDown(e, {
            onEscape: activeSearchOpen
              ? () => {
                  if (activeSearchQuery) {
                    if (isMobile && mobileChrome) {
                      mobileChrome.onSearchChange('');
                    } else {
                      onSearchChange('');
                    }
                    searchInputRef.current?.focus();
                  } else if (isMobile && mobileChrome) {
                    mobileChrome.onCloseSearch();
                  } else {
                    onCloseSearch();
                  }
                }
              : undefined,
          });
        }}
      >
        {scrollAnchor}
        {visibleThreads.length === 0 ? (
          <div className="nara-empty-muted">
            {initialLoading
              ? t('threads.loading')
              : scopedBuddy && filter === 'all' ? t('buddy.empty',{name:scopedBuddy.name}) : filter !== 'all' || filtersActive || effectiveSearchQuery
                ? t('threads.emptyFiltered')
                : statusMode === 'archived'
                  ? t('threads.emptyArchived')
                  : t('threads.emptyActive', { shortcut: shortcuts.newThread })}
          </div>
        ) : (
          <>
            {pinnedThreads.length > 0 && (() => {
              const pinnedKey = 'section:pinned';
              const collapsed = collapsedGroups.has(pinnedKey);
              const pinnedNeedsYou = pinnedThreads.filter((th) => th.needsYou).length;
              const pinnedRunning = pinnedThreads.filter((th) => th.running).length;
              return (
                <div className={`nara-project-group ${collapsed ? 'collapsed' : 'expanded'}`}>
                  <button
                    type="button"
                    className={`nara-group-header ${collapsed ? 'collapsed' : ''}`}
                    aria-expanded={!collapsed}
                    data-scroll-key={`g:${pinnedKey}`}
                    onClick={() => toggleGroupCollapsed(pinnedKey)}
                  >
                    <span className="nara-group-title-wrap">
                      <Pin size={12} className="nara-group-folder-icon" />
                      <span className="nara-group-label">{t('threads.pinned')}</span>
                    </span>

                    {collapsed && (pinnedNeedsYou > 0 || pinnedRunning > 0) && (
                      <span className="nara-group-status-dots">
                        {pinnedNeedsYou > 0 && (
                          <span
                            className="nara-needs-dot"
                            title={t('threads.groupNeedYou', { count: pinnedNeedsYou })}
                          />
                        )}
                        {pinnedRunning > 0 && (
                          <span
                            className="nara-running-dot"
                            title={t('threads.groupRunning', { count: pinnedRunning })}
                          />
                        )}
                      </span>
                    )}

                    <span className="nara-group-rule" aria-hidden="true" />

                    <span className="nara-group-meta">
                      <span className="nara-group-count">{pinnedThreads.length}</span>
                      <span className="nara-group-chevron" aria-hidden="true">
                        <ChevronDown size={12} strokeWidth={1.9} />
                      </span>
                    </span>
                  </button>
                  {!collapsed && pinnedThreads.map(renderThreadRow)}
                </div>
              );
            })()}

            {unpinnedThreads.length > 0 && (filters.groupByProject ? (
              groupedThreads.map((group) => {
                const storageKey = `project:${group.key}`;
                const collapsed = collapsedGroups.has(storageKey);
                const groupNeedsYou = group.threads.filter((th) => th.needsYou).length;
                const groupRunning = group.threads.filter((th) => th.running).length;
                const groupLabel = group.hasProject ? group.label : t('threads.filter.noProject');
                const iconThread = group.threads.find(
                  (th) =>
                    th.projectIcon &&
                    !(
                      th.projectIcon.startsWith('cindy-media://') &&
                      (th.remoteHostId || !th.executorOnline)
                    ),
                );
                const projectTarget =
                  onNewThreadForProject && group.hasProject
                    ? resolveProjectGroupNewThreadTarget(group, {
                        allThreads: threads,
                        onlineRunnerIds,
                      })
                    : null;
                const canStartInProject = Boolean(canCreateThread && projectTarget?.online);
                const targetDiffersFromHeaderPath = Boolean(
                  projectTarget?.online &&
                    group.fullPath &&
                    projectTarget.workingDir !== group.fullPath,
                );
                const baseProjectNewThreadLabel = t('threads.newThreadInProject', {
                  project: targetDiffersFromHeaderPath && projectTarget
                    ? `${projectTarget.executorName} · ${projectTarget.workingDir}`
                    : groupLabel,
                });
                const projectNewThreadLabel = !canCreateThread
                  ? t('threads.noOnlineDevices')
                  : projectTarget && !projectTarget.online
                    ? t('threads.offlineTooltip', {
                        title: baseProjectNewThreadLabel,
                        device: projectTarget.executorName,
                      })
                    : baseProjectNewThreadLabel;
                if (projectTarget) {
                  projectActionLabels.set(group.key, projectNewThreadLabel);
                }
                const groupTitleAndRule = (
                  <>
                    <span className="nara-group-title-wrap">
                      {group.hasProject &&
                        (iconThread?.projectIcon ? (
                          <ProjectIcon
                            icon={iconThread.projectIcon}
                            name={groupLabel}
                            deviceId={iconThread.executorId}
                            dir={iconThread.projectDir ?? ''}
                            size={14}
                            inline
                          />
                        ) : (
                          <FolderClosed size={13} className="nara-group-folder-icon" />
                        ))}
                      <span className="nara-group-label">{groupLabel}</span>
                    </span>

                    {collapsed && (groupNeedsYou > 0 || groupRunning > 0) && (
                      <span className="nara-group-status-dots">
                        {groupNeedsYou > 0 && (
                          <span
                            className="nara-needs-dot"
                            title={t('threads.groupNeedYou', { count: groupNeedsYou })}
                          />
                        )}
                        {groupRunning > 0 && (
                          <span
                            className="nara-running-dot"
                            title={t('threads.groupRunning', { count: groupRunning })}
                          />
                        )}
                      </span>
                    )}

                    <span className="nara-group-rule" aria-hidden="true" />
                  </>
                );
                return (
                  <div
                    key={group.key}
                    className={`nara-project-group ${collapsed ? 'collapsed' : 'expanded'}`}
                  >
                    {projectTarget ? (
                      <div
                        className={`nara-group-header-row ${collapsed ? 'collapsed' : ''}`}
                        data-scroll-key={`g:${storageKey}`}
                      >
                        <button
                          type="button"
                          className={`nara-group-header ${collapsed ? 'collapsed' : ''}`}
                          aria-expanded={!collapsed}
                          onClick={() => toggleGroupCollapsed(storageKey)}
                          title={group.fullPath ?? groupLabel}
                        >
                          {groupTitleAndRule}
                        </button>
                        <span
                          className="nara-group-new-thread-wrap"
                          onPointerEnter={(e) => {
                            if (e.pointerType !== 'mouse') return;
                            projectActionTooltip.show(
                              group.key,
                              projectNewThreadLabel,
                              e.currentTarget,
                            );
                          }}
                          onPointerLeave={() => projectActionTooltip.dismiss(group.key)}
                          onClick={(e) => {
                            if (canStartInProject) return;
                            e.stopPropagation();
                            projectActionTooltip.toggle(
                              group.key,
                              projectNewThreadLabel,
                              e.currentTarget,
                            );
                          }}
                        >
                          <button
                            type="button"
                            className="nara-group-new-thread-btn"
                            disabled={!canStartInProject}
                            aria-label={projectNewThreadLabel}
                            onFocus={(e) => {
                              if (isMobile) return;
                              projectActionTooltip.show(
                                group.key,
                                projectNewThreadLabel,
                                e.currentTarget,
                              );
                            }}
                            onBlur={() => projectActionTooltip.dismiss(group.key)}
                            onClick={() => {
                              if (!canStartInProject) return;
                              dismissHover();
                              projectActionTooltip.dismiss();
                              onNewThreadForProject?.({
                                executorId: projectTarget.executorId,
                                workingDir: projectTarget.workingDir,
                              });
                            }}
                          >
                            <SquarePen size={13} strokeWidth={1.85} />
                          </button>
                        </span>
                        <span
                          className="nara-group-meta"
                          aria-hidden="true"
                          onClick={() => toggleGroupCollapsed(storageKey)}
                        >
                          <span className="nara-group-count">{group.threads.length}</span>
                          <span className="nara-group-chevron">
                            <ChevronDown size={12} strokeWidth={1.9} />
                          </span>
                        </span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className={`nara-group-header ${collapsed ? 'collapsed' : ''}`}
                        aria-expanded={!collapsed}
                        data-scroll-key={`g:${storageKey}`}
                        onClick={() => toggleGroupCollapsed(storageKey)}
                        title={group.fullPath ?? groupLabel}
                      >
                        {groupTitleAndRule}

                        <span className="nara-group-meta">
                          <span className="nara-group-count">{group.threads.length}</span>
                          <span className="nara-group-chevron" aria-hidden="true">
                            <ChevronDown size={12} strokeWidth={1.9} />
                          </span>
                        </span>
                      </button>
                    )}
                    {!collapsed && group.threads.map(renderThreadRow)}
                  </div>
                );
              })
            ) : (
              (() => {
                const flatKey = statusMode === 'archived' ? 'section:archived' : 'section:threads';
                const collapsed = collapsedGroups.has(flatKey);
                const flatNeedsYou = unpinnedThreads.filter((th) => th.needsYou).length;
                const flatRunning = unpinnedThreads.filter((th) => th.running).length;
                return (
                  <div className={`nara-project-group ${collapsed ? 'collapsed' : 'expanded'}`}>
                    <button
                      type="button"
                      className={`nara-group-header ${collapsed ? 'collapsed' : ''}`}
                      aria-expanded={!collapsed}
                      data-scroll-key={`g:${flatKey}`}
                      onClick={() => toggleGroupCollapsed(flatKey)}
                    >
                      <span className="nara-group-title-wrap">
                        <span className="nara-group-label">
                          {statusMode === 'archived' ? t('threads.recentlyArchived') : t('threads.title')}
                        </span>
                      </span>

                      {collapsed && (flatNeedsYou > 0 || flatRunning > 0) && (
                        <span className="nara-group-status-dots">
                          {flatNeedsYou > 0 && (
                            <span
                              className="nara-needs-dot"
                              title={t('threads.groupNeedYou', { count: flatNeedsYou })}
                            />
                          )}
                          {flatRunning > 0 && (
                            <span
                              className="nara-running-dot"
                              title={t('threads.groupRunning', { count: flatRunning })}
                            />
                          )}
                        </span>
                      )}

                      <span className="nara-group-rule" aria-hidden="true" />

                      <span className="nara-group-meta">
                        <span className="nara-group-count">{unpinnedThreads.length}</span>
                        <span className="nara-group-chevron" aria-hidden="true">
                          <ChevronDown size={12} strokeWidth={1.9} />
                        </span>
                      </span>
                    </button>
                    {!collapsed && unpinnedThreads.map(renderThreadRow)}
                  </div>
                );
              })()
            ))}
          </>
        )}
      </div>

      <ThreadHoverCardPortal
        controller={hoverController}
        enabled={hoverEnabled && !showFullTextSearch}
        entries={hoverEntries}
      />
      <ProjectActionTooltipPortal
        controller={projectActionTooltip}
        tooltipId={projectActionTooltipId}
        labelsByKey={projectActionLabels}
      />

      <div className="nara-sidebar-footer" hidden={showFullTextSearch}>
        {hasMoreOlder && (
          <button
            type="button"
            className="nara-footer-link"
            onClick={onShowOlder}
          >
            <History size={12} className="nara-footer-link-icon is-stacked-only" aria-hidden="true" />
            <span>{t('threads.showOlder')}</span>
          </button>
        )}
        <button
          type="button"
          className={`nara-footer-link ${statusMode === 'archived' ? 'active' : ''}`}
          onClick={() => onStatusModeChange(statusMode === 'archived' ? 'active' : 'archived')}
        >
          <Archive size={12} className="nara-footer-link-icon" />
          <span>{statusMode === 'archived' ? t('threads.backToActive') : t('threads.recentlyArchived')}</span>
        </button>
      </div>

      {sidebarBottomSlot}
      {!isMobile && desktopChrome && <DesktopSidebarFooter chrome={desktopChrome} />}

      {isMobile && mobileChrome && (
        <MobileDrawerDock
          {...mobileChrome}
          searchInputRef={searchInputRef}
          onSubmitSearch={() => {
            if (showFullTextSearch && firstSearchResultRef.current && onSelectSearchResult) {
              onSelectSearchResult(firstSearchResultRef.current);
            } else if (!showFullTextSearch && firstDisplayedThread) {
              onSelectThread(firstDisplayedThread);
            }
          }}
          onFocusFirstResult={() =>
            showFullTextSearch
              ? focusFirstConversationSearchItem(searchResultsRef.current)
              : Boolean(focusFirstThreadListRow(threadListRef.current))
          }
        />
      )}
    </aside>
  );
}
