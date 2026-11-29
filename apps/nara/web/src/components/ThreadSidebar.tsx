import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Diamond,
  Folder,
  ListFilter,
  Loader2,
  PanelLeftClose,
  RefreshCw,
  Search,
  SquarePen,
  X,
} from 'lucide-react';
import type { RunnerDevice, UnifiedThread } from '../types';
import {
  countWaitingOnFacets,
  DEFAULT_THREAD_FILTERS,
  filterThreads,
  getActiveFilterBadge,
  getTimeRangeLabel,
  groupThreadsByProject,
  hasActiveFilters,
  listProjectFacets,
  NO_PROJECT_KEY,
  TIME_RANGE_OPTIONS,
  WAITING_ON_LABELS,
  type SidebarStatusFilter,
  type ThreadFiltersState,
  type WaitingOnFilter,
} from '../threadFilters';

export type SidebarFilter = SidebarStatusFilter;

type OpenSubmenu = 'time' | 'project' | 'waiting' | null;

export function ThreadSidebar({
  threads,
  runners,
  selectedExecutorId,
  selectedThreadId,
  statusMode,
  filter,
  filters,
  searchOpen,
  searchQuery,
  loading,
  canCreateThread,
  hasMoreOlder,
  onSelectExecutor,
  onToggleSidebar,
  onToggleSearch,
  onSearchChange,
  onFilterChange,
  onFiltersChange,
  onStatusModeChange,
  onShowOlder,
  onSelectThread,
  onNewThread,
  onRefresh,
}: {
  threads: UnifiedThread[];
  runners: RunnerDevice[];
  selectedExecutorId: string | null;
  selectedThreadId: string | null;
  statusMode: 'active' | 'archived';
  filter: SidebarFilter;
  filters: ThreadFiltersState;
  searchOpen: boolean;
  searchQuery: string;
  loading: boolean;
  canCreateThread: boolean;
  hasMoreOlder: boolean;
  onSelectExecutor: (deviceId: string | null) => void;
  onToggleSidebar: () => void;
  onToggleSearch: () => void;
  onSearchChange: (q: string) => void;
  onFilterChange: (next: SidebarFilter) => void;
  onFiltersChange: (next: ThreadFiltersState) => void;
  onStatusModeChange: (next: 'active' | 'archived') => void;
  onShowOlder: () => void;
  onSelectThread: (thread: UnifiedThread) => void;
  onNewThread: () => void;
  onRefresh: () => void;
}) {
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const filterWrapRef = useRef<HTMLDivElement | null>(null);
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

  const toggleGroupCollapsed = useCallback((groupKey: string) => {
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

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  // Close Filters popover on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (filterWrapRef.current && !filterWrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setOpenSubmenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
        setOpenSubmenu(null);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const needsYouCount = useMemo(() => threads.filter((t) => t.needsYou).length, [threads]);
  const runningCount = useMemo(() => threads.filter((t) => t.running).length, [threads]);
  const projectFacets = useMemo(() => listProjectFacets(threads), [threads]);
  const waitingCounts = useMemo(() => countWaitingOnFacets(threads), [threads]);

  const visibleThreads = useMemo(
    () =>
      filterThreads(threads, {
        statusFilter: filter,
        filters,
        searchQuery,
      }),
    [threads, filter, filters, searchQuery],
  );

  const groupedThreads = useMemo(
    () => (filters.groupByProject ? groupThreadsByProject(visibleThreads) : []),
    [visibleThreads, filters.groupByProject],
  );

  const filtersActive = hasActiveFilters(filters);
  const filterBadge = useMemo(() => getActiveFilterBadge(filters), [filters]);

  const selectedProjectLabel =
    filters.project === 'all'
      ? 'All Projects'
      : filters.project === NO_PROJECT_KEY
        ? 'No Project'
        : filters.project;

  const updateFilters = (patch: Partial<ThreadFiltersState>, closeMenu = false) => {
    onFiltersChange({ ...filters, ...patch });
    if (closeMenu) {
      setMenuOpen(false);
      setOpenSubmenu(null);
    }
  };

  const renderThreadRow = (thread: UnifiedThread) => {
    const active = thread.id === selectedThreadId;
    const iconClass = [
      'nara-thread-icon-wrap',
      thread.running ? 'running' : '',
      thread.needsYou ? 'needs-you' : '',
      !thread.executorOnline ? 'offline' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const tooltip = thread.executorOnline
      ? thread.title
      : `${thread.title}（执行器 ${thread.executorName} 已离线）`;
    return (
      <button
        key={thread.id}
        type="button"
        role="listitem"
        className={`nara-thread-row ${active ? 'active' : ''}`}
        onClick={() => onSelectThread(thread)}
        title={tooltip}
      >
        <div className={iconClass}>
          {thread.running ? (
            <Loader2 size={13} className="nara-spin" />
          ) : (
            <Diamond size={13} strokeWidth={1.75} />
          )}
          {thread.needsYou && <span className="nara-thread-badge-dot needs" />}
        </div>
        <div className="nara-thread-body">
          <div className="nara-thread-title">{thread.title}</div>
          {thread.preview && <div className="nara-thread-preview">{thread.preview}</div>}
        </div>
      </button>
    );
  };

  const waitingOptions: Array<{ value: WaitingOnFilter; label: string; count?: number }> = [
    { value: 'all', label: WAITING_ON_LABELS.all },
    { value: 'anything', label: WAITING_ON_LABELS.anything, count: waitingCounts.anything },
    { value: 'user', label: WAITING_ON_LABELS.user, count: waitingCounts.user },
    { value: 'schedule', label: WAITING_ON_LABELS.schedule, count: waitingCounts.schedule },
  ];

  return (
    <aside className="nara-sidebar" aria-label="Threads">
      <div className="nara-sidebar-top">
        <button
          type="button"
          className="nara-icon-btn"
          onClick={onToggleSidebar}
          title="隐藏侧栏 (⌘B)"
          aria-label="Hide Sidebar"
        >
          <PanelLeftClose size={16} />
        </button>

        <div className="nara-sidebar-top-right">
          <button
            type="button"
            className="nara-icon-btn"
            onClick={onRefresh}
            disabled={loading}
            title="刷新全部 Thread"
            aria-label="Refresh Threads"
          >
            <RefreshCw size={14} className={loading ? 'nara-spin' : ''} />
          </button>
          <button
            type="button"
            className={`nara-icon-btn ${searchOpen ? 'active' : ''}`}
            onClick={onToggleSearch}
            title="搜索 Thread"
            aria-label="Search Threads"
          >
            <Search size={15} />
          </button>
          <button
            type="button"
            className="nara-new-thread-circle"
            onClick={onNewThread}
            disabled={!canCreateThread}
            title={canCreateThread ? '新建 Thread (⌘K)' : '暂无在线 Runner'}
            aria-label="New Thread"
          >
            <SquarePen size={14} />
          </button>
        </div>
      </div>

      {runners.length > 0 && (
        <div style={{ padding: '0 10px 8px' }}>
          <select
            className="nara-input"
            aria-label="选择工作的 Cindy 设备"
            style={{ width: '100%', height: 30, fontSize: 12, padding: '0 8px' }}
            value={selectedExecutorId ?? ''}
            onChange={(e) => onSelectExecutor(e.target.value || null)}
          >
            <option value="">
              全部在线设备 ({runners.filter((r) => r.online && r.remoteControlEnabled).length})
            </option>
            {runners.map((r) => (
              <option key={r.deviceId} value={r.deviceId} disabled={!r.online || !r.remoteControlEnabled}>
                {r.online && r.remoteControlEnabled ? '● ' : '○ '}
                {r.name}
                {r.online && !r.remoteControlEnabled ? ' (未开远控)' : !r.online ? ' (离线)' : ''}
              </option>
            ))}
          </select>
        </div>
      )}

      {searchOpen && (
        <div className="nara-search-wrap">
          <div className="nara-search-box">
            <Search size={13} className="nara-search-icon" />
            <input
              ref={searchInputRef}
              className="nara-search-input"
              placeholder="搜索标题、摘要或项目…"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="nara-icon-btn"
                style={{ position: 'absolute', right: 2, width: 24, height: 24 }}
                onClick={() => onSearchChange('')}
                aria-label="Clear search"
              >
                <X size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Amp-style status + Filters strip */}
      <div className="nara-status-strip">
        <div className="nara-status-pills">
          <button
            type="button"
            className={`nara-status-btn ${filter === 'needs_you' ? 'active' : ''}`}
            onClick={() => onFilterChange(filter === 'needs_you' ? 'all' : 'needs_you')}
            title="筛选待处理的授权或提问"
            aria-pressed={filter === 'needs_you'}
          >
            <span className="nara-status-count">{needsYouCount}</span>
            <span>Need You</span>
            {needsYouCount > 0 && <span className="nara-needs-dot" />}
          </button>

          <button
            type="button"
            className={`nara-status-btn ${filter === 'running' ? 'active' : ''}`}
            onClick={() => onFilterChange(filter === 'running' ? 'all' : 'running')}
            title="筛选正在运行中的 Thread"
            aria-pressed={filter === 'running'}
          >
            <span className="nara-status-count">{runningCount}</span>
            <span>Running</span>
            {runningCount > 0 && <span className="nara-running-dot" />}
          </button>
        </div>

        {/* Amp Filters button & popover */}
        <div className="nara-filter-wrap" ref={filterWrapRef}>
          <button
            type="button"
            className={`nara-filter-trigger ${filterBadge.active ? 'has-active' : ''} ${menuOpen ? 'open' : ''}`}
            onClick={() => {
              setMenuOpen((v) => !v);
              setOpenSubmenu(null);
            }}
            aria-label="Filters"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="Filters"
          >
            <ListFilter size={14} />
            {filterBadge.active && (
              <>
                {filterBadge.kind === 'project' && <Folder size={12} />}
                {filterBadge.kind === 'time' && <Clock size={12} />}
                <span className="nara-filter-badge-label">{filterBadge.label}</span>
              </>
            )}
          </button>

          {menuOpen && (
            <div className="nara-filter-menu" role="menu" aria-label="Thread Filters">
              {/* 1. Time Range */}
              <div
                className="nara-filter-sub-anchor"
                onMouseEnter={() => setOpenSubmenu('time')}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={`nara-filter-row ${openSubmenu === 'time' ? 'highlighted' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'time' ? null : 'time'))}
                >
                  <span className="nara-filter-row-label">Time Range</span>
                  <span className="nara-filter-row-value">
                    <span>{getTimeRangeLabel(filters.timeRange)}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>

                {openSubmenu === 'time' && (
                  <div className="nara-filter-submenu" role="menu" aria-label="Time Range">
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
                          <span className="nara-filter-sub-text">{opt.label}</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 2. Project */}
              <div
                className="nara-filter-sub-anchor"
                onMouseEnter={() => setOpenSubmenu('project')}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={`nara-filter-row ${openSubmenu === 'project' ? 'highlighted' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'project' ? null : 'project'))}
                >
                  <span className="nara-filter-row-label">Project</span>
                  <span className="nara-filter-row-value">
                    <span className="nara-filter-value-truncate">{selectedProjectLabel}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>

                {openSubmenu === 'project' && (
                  <div className="nara-filter-submenu nara-filter-submenu-projects" role="menu" aria-label="Project">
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
                      <span className="nara-filter-sub-text">All Projects</span>
                    </button>

                    {projectFacets.length > 0 && <div className="nara-filter-divider" />}

                    {projectFacets.map((proj) => (
                      <button
                        key={proj.key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={filters.project === proj.key}
                        className="nara-filter-sub-row"
                        title={proj.fullPath ?? proj.label}
                        onClick={() => updateFilters({ project: proj.key }, true)}
                      >
                        <span className="nara-filter-radio-slot">
                          {filters.project === proj.key ? (
                            <span className="nara-filter-radio-dot" />
                          ) : (
                            <Folder size={13} className="nara-filter-folder-icon" />
                          )}
                        </span>
                        <span className="nara-filter-sub-text">{proj.label}</span>
                        <span className="nara-filter-sub-count">{proj.count}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* 3. Waiting On */}
              <div
                className="nara-filter-sub-anchor"
                onMouseEnter={() => setOpenSubmenu('waiting')}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={`nara-filter-row ${openSubmenu === 'waiting' ? 'highlighted' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'waiting' ? null : 'waiting'))}
                >
                  <span className="nara-filter-row-label">Waiting On</span>
                  <span className="nara-filter-row-value">
                    <span>{WAITING_ON_LABELS[filters.waitingOn]}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>

                {openSubmenu === 'waiting' && (
                  <div className="nara-filter-submenu" role="menu" aria-label="Waiting On">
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
                <span className="nara-filter-row-label">Group by Project</span>
              </button>

              {/* 5. Clear Filters (shown only when any filter is active, matching Amp) */}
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
                    <span className="nara-filter-row-label">Clear Filters</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Thread list: either Grouped by Project (Amp default) or flat unified Threads */}
      <div className="nara-thread-list" role="list">
        {visibleThreads.length === 0 ? (
          <div className="nara-empty-muted">
            {loading
              ? '正在同步所有在线 Runner…'
              : filter !== 'all' || filtersActive || searchQuery
                ? '没有匹配的 Thread'
                : statusMode === 'archived'
                  ? '暂无归档 Thread'
                  : '暂无 Thread，按 ⌘K 新建'}
          </div>
        ) : filters.groupByProject ? (
          groupedThreads.map((group) => {
            const storageKey = `project:${group.key}`;
            const collapsed = collapsedGroups.has(storageKey);
            const groupNeedsYou = group.threads.filter((t) => t.needsYou).length;
            const groupRunning = group.threads.filter((t) => t.running).length;
            return (
              <div
                key={group.key}
                className={`nara-project-group ${collapsed ? 'collapsed' : 'expanded'}`}
              >
                <button
                  type="button"
                  className={`nara-group-header ${collapsed ? 'collapsed' : ''}`}
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroupCollapsed(storageKey)}
                  title={group.fullPath ?? group.label}
                >
                  <span className="nara-group-title-wrap">
                    {group.hasProject && <Folder size={13} className="nara-group-folder-icon" />}
                    <span className="nara-group-label">{group.label}</span>
                  </span>

                  {collapsed && (groupNeedsYou > 0 || groupRunning > 0) && (
                    <span className="nara-group-status-dots">
                      {groupNeedsYou > 0 && (
                        <span
                          className="nara-needs-dot"
                          title={`${groupNeedsYou} Need You`}
                        />
                      )}
                      {groupRunning > 0 && (
                        <span
                          className="nara-running-dot"
                          title={`${groupRunning} Running`}
                        />
                      )}
                    </span>
                  )}

                  <span className="nara-group-rule" aria-hidden="true" />

                  <span className="nara-group-meta">
                    <span className="nara-group-count">{group.threads.length}</span>
                    <span className="nara-group-chevron" aria-hidden="true">
                      <ChevronDown size={12} strokeWidth={1.9} />
                    </span>
                  </span>
                </button>
                {!collapsed && group.threads.map(renderThreadRow)}
              </div>
            );
          })
        ) : (
          (() => {
            const flatKey = statusMode === 'archived' ? 'section:archived' : 'section:threads';
            const collapsed = collapsedGroups.has(flatKey);
            const flatNeedsYou = visibleThreads.filter((t) => t.needsYou).length;
            const flatRunning = visibleThreads.filter((t) => t.running).length;
            return (
              <div className={`nara-project-group ${collapsed ? 'collapsed' : 'expanded'}`}>
                <button
                  type="button"
                  className={`nara-group-header ${collapsed ? 'collapsed' : ''}`}
                  aria-expanded={!collapsed}
                  onClick={() => toggleGroupCollapsed(flatKey)}
                >
                  <span className="nara-group-title-wrap">
                    <span className="nara-group-label">
                      {statusMode === 'archived' ? 'Recently Archived' : 'Threads'}
                    </span>
                  </span>

                  {collapsed && (flatNeedsYou > 0 || flatRunning > 0) && (
                    <span className="nara-group-status-dots">
                      {flatNeedsYou > 0 && (
                        <span className="nara-needs-dot" title={`${flatNeedsYou} Need You`} />
                      )}
                      {flatRunning > 0 && (
                        <span className="nara-running-dot" title={`${flatRunning} Running`} />
                      )}
                    </span>
                  )}

                  <span className="nara-group-rule" aria-hidden="true" />

                  <span className="nara-group-meta">
                    <span className="nara-group-count">{visibleThreads.length}</span>
                    <span className="nara-group-chevron" aria-hidden="true">
                      <ChevronDown size={12} strokeWidth={1.9} />
                    </span>
                  </span>
                </button>
                {!collapsed && visibleThreads.map(renderThreadRow)}
              </div>
            );
          })()
        )}
      </div>

      <div className="nara-sidebar-footer">
        {hasMoreOlder && (
          <button
            type="button"
            className="nara-footer-link"
            onClick={onShowOlder}
            disabled={loading}
          >
            <span>Show Older</span>
          </button>
        )}
        <button
          type="button"
          className={`nara-footer-link ${statusMode === 'archived' ? 'active' : ''}`}
          onClick={() => onStatusModeChange(statusMode === 'archived' ? 'active' : 'archived')}
        >
          <Archive size={12} />
          <span>{statusMode === 'archived' ? 'Back to Active' : 'Recently Archived'}</span>
        </button>
      </div>
    </aside>
  );
}
