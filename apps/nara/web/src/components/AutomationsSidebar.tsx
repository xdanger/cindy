import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  PanelLeftClose,
  Plus,
  Search,
  X,
} from 'lucide-react';
import type { RunnerDevice, UnifiedSchedule } from '../types';
import { MarkAllRunsRead } from './automation/MarkAllRunsRead';
import { ProjectImports } from './automation/ProjectImports';
import { TemplateCards, type AutomationTemplateRef } from './automation/TemplateCards';
import { isRunnerReady } from './automation/useAutomationDevice';
import { formatAutomationDisplayName, useI18n } from '../i18n';
import { useMinuteClock } from '../useMinuteClock';
import {
  formatRelativeScheduleTime,
  formatScheduleCadence,
  isScheduleInFailedState,
} from '../schedules';
import { isImeComposing } from '../ime';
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
import { focusFirstThreadListRow, handleThreadListKeyDown } from '../threadListNavigation';
import { useHorizontalScrollStrip } from '../useHorizontalScrollStrip';
import { ScheduleClock } from './ScheduleClock';
import { ThreadCrystal } from './ThreadCrystal';

export type AutomationsStatusFilter = 'all' | 'active' | 'paused' | 'failed';

export function AutomationsSidebar({
  schedules,
  selectedScheduleId,
  loading,
  shortcuts,
  isMobile = false,
  mobileChrome,
  desktopChrome,
  sidebarBottomSlot,
  onToggleSidebar,
  onSelectSchedule,
  onCreate,
  runners = [],
}: {
  schedules: readonly UnifiedSchedule[];
  selectedScheduleId: string | null;
  loading: boolean;
  shortcuts: {
    toggleSidebar: string;
  };
  isMobile?: boolean;
  mobileChrome?: MobileDrawerChromeProps;
  desktopChrome?: DesktopSidebarChromeProps;
  sidebarBottomSlot?: ReactNode;
  onToggleSidebar: () => void;
  onSelectSchedule: (schedule: UnifiedSchedule) => void;
  onCreate?: (template?: AutomationTemplateRef) => void;
  runners?: readonly RunnerDevice[];
}) {
  const { t, locale } = useI18n();
  const [statusFilter, setStatusFilter] = useState<AutomationsStatusFilter>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (searchOpen || (isMobile && mobileChrome?.searchOpen)) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen, isMobile, mobileChrome?.searchOpen]);

  const counts = useMemo(() => {
    let active = 0;
    let paused = 0;
    let failed = 0;
    for (const item of schedules) {
      if (item.status === 'active') active += 1;
      if (item.status === 'paused') paused += 1;
      if (isScheduleInFailedState(item)) {
        failed += 1;
      }
    }
    return { active, paused, failed };
  }, [schedules]);

  const effectiveQuery = (isMobile ? mobileChrome?.searchQuery ?? '' : searchOpen ? searchQuery : '').trim().toLowerCase();

  const visibleSchedules = useMemo(() => {
    return schedules.filter((item) => {
      if (statusFilter === 'active' && item.status !== 'active') return false;
      if (statusFilter === 'paused' && item.status !== 'paused') return false;
      if (statusFilter === 'failed' && !isScheduleInFailedState(item)) {
        return false;
      }
      if (!effectiveQuery) return true;
      const displayName = formatAutomationDisplayName(item.name, t);
      const haystack = `${displayName} ${item.name} ${item.prompt} ${item.projectName ?? ''} ${item.cronExpr}`.toLowerCase();
      return haystack.includes(effectiveQuery);
    });
  }, [schedules, statusFilter, effectiveQuery, t]);

  const activeLabel = t('automations.filter.active');
  const pausedLabel = t('automations.filter.paused');
  const failedLabel = t('automations.filter.failed');
  const statusPillsScroll = useHorizontalScrollStrip<HTMLDivElement>(
    `${counts.active}:${counts.paused}:${counts.failed}:${activeLabel}:${pausedLabel}:${failedLabel}:${isMobile}`,
  );

  const templateDevice = runners.find(isRunnerReady)?.deviceId;

  const toggleSearch = () =>
    setSearchOpen((v) => {
      if (v) setSearchQuery('');
      return !v;
    });
  const hideSidebarLabel = t('nav.hideSidebar', { shortcut: shortcuts.toggleSidebar });
  const translateFn = t as (k: string, p?: Record<string, string | number>) => string;
  // Schedule times can be in the future, so format against the live wall time; the clock only re-renders.
  useMinuteClock();

  return (
    <aside className={`nara-sidebar ${isMobile ? 'is-mobile' : ''}`} aria-label={t('automations.title')}>
      {isMobile && mobileChrome ? (
        <MobileDrawerHeader {...mobileChrome} title={t('automations.title')} />
      ) : desktopChrome ? (
        <DesktopSidebarHeader
          chrome={desktopChrome}
          searchOpen={searchOpen}
          searchLabel={t('threads.searchShort')}
          onToggleSearch={toggleSearch}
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
              onClick={toggleSearch}
              title={t('threads.searchShort')}
              aria-label={t('threads.searchShort')}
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
                placeholder={t('automations.searchPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (searchQuery) setSearchQuery('');
                    else setSearchOpen(false);
                  } else if (e.key === 'Enter' && visibleSchedules[0]) {
                    e.preventDefault();
                    onSelectSchedule(visibleSchedules[0]);
                  } else if (
                    e.key === 'ArrowDown' &&
                    !e.metaKey &&
                    !e.ctrlKey &&
                    !e.altKey &&
                    !e.shiftKey
                  ) {
                    if (focusFirstThreadListRow(listRef.current)) {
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
                  onClick={() => setSearchQuery('')}
                  aria-label={t('threads.clearSearch')}
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="nara-icon-btn nara-search-close-btn"
              onClick={() => {
                setSearchOpen(false);
                setSearchQuery('');
              }}
              title={t('threads.closeSearch')}
              aria-label={t('threads.closeSearch')}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* Amp-style status filter strip */}
      <div className="nara-status-strip">
        <div
          ref={statusPillsScroll.ref}
          className={`nara-status-pills ${statusPillsScroll.edgeClassName}`.trim()}
          onScroll={statusPillsScroll.onScroll}
        >
          <button
            type="button"
            className={`nara-status-btn ${statusFilter === 'active' ? 'active' : ''}`}
            onClick={() => setStatusFilter((v) => (v === 'active' ? 'all' : 'active'))}
            aria-pressed={statusFilter === 'active'}
          >
            <span className="nara-status-count">{counts.active}</span>
            <span>{activeLabel}</span>
          </button>

          <button
            type="button"
            className={`nara-status-btn ${statusFilter === 'paused' ? 'active' : ''}`}
            onClick={() => setStatusFilter((v) => (v === 'paused' ? 'all' : 'paused'))}
            aria-pressed={statusFilter === 'paused'}
          >
            <span className="nara-status-count">{counts.paused}</span>
            <span>{pausedLabel}</span>
          </button>

          {counts.failed > 0 && (
            <button
              type="button"
              className={`nara-status-btn ${statusFilter === 'failed' ? 'active' : ''}`}
              onClick={() => setStatusFilter((v) => (v === 'failed' ? 'all' : 'failed'))}
              aria-pressed={statusFilter === 'failed'}
            >
              <span className="nara-status-count">{counts.failed}</span>
              <span>{failedLabel}</span>
              <span className="nara-sched-alert-dot inline" />
            </button>
          )}
        </div>
        {isMobile && <MarkAllRunsRead schedules={schedules} />}
        {onCreate && (
          <button
            type="button"
            className="nara-icon-btn nara-auto-sidebar-new"
            title={t('automationEditor.new')}
            aria-label={t('automationEditor.new')}
            onClick={() => onCreate()}
          >
            <Plus size={16} />
          </button>
        )}
      </div>

      {/* Flat, device-agnostic Automations list */}
      <div
        ref={listRef}
        className="nara-thread-list"
        role="list"
        onKeyDown={(e) => {
          const activeSearchOpen = isMobile ? Boolean(mobileChrome?.searchOpen) : searchOpen;
          const activeSearchQuery = isMobile ? (mobileChrome?.searchQuery ?? '') : searchQuery;
          handleThreadListKeyDown(e, {
            onEscape: activeSearchOpen
              ? () => {
                  if (activeSearchQuery) {
                    if (isMobile && mobileChrome) {
                      mobileChrome.onSearchChange('');
                    } else {
                      setSearchQuery('');
                    }
                    searchInputRef.current?.focus();
                  } else if (isMobile && mobileChrome) {
                    mobileChrome.onCloseSearch();
                  } else {
                    setSearchOpen(false);
                  }
                }
              : undefined,
          });
        }}
      >
        {isMobile && !effectiveQuery && <ProjectImports runners={runners} />}
        {visibleSchedules.length === 0 ? (
          <div className="nara-empty-muted">
            {loading && schedules.length === 0
              ? t('automations.loading')
              : statusFilter !== 'all' || effectiveQuery
                ? t('automations.emptyFiltered')
                : t('automations.empty')}
          </div>
        ) : (
          <div className="nara-project-group expanded">
            <div className="nara-group-header nara-group-header-static">
              <span className="nara-group-title-wrap">
                <span className="nara-group-label">{t('automations.title')}</span>
              </span>
              <span className="nara-group-rule" aria-hidden="true" />
              <span className="nara-group-meta">
                <span className="nara-group-count">{visibleSchedules.length}</span>
              </span>
            </div>
            {visibleSchedules.map((schedule) => {
              const active = schedule.id === selectedScheduleId;
              const cadence = formatScheduleCadence(schedule, translateFn, locale);
              const nextRel =
                schedule.status === 'active' && !schedule.manual
                  ? formatRelativeScheduleTime(schedule.nextFireAt, translateFn)
                  : null;
              const subtitle = schedule.running
                ? t('automations.status.running')
                : schedule.status === 'paused'
                  ? `${cadence} · ${t('automations.status.paused')}`
                  : nextRel
                    ? `${cadence} · ${nextRel}`
                    : cadence;
              const hasFailed = schedule.unreadFailedCount > 0;
              const iconClass = [
                'nara-thread-icon-wrap',
                schedule.running ? 'running' : '',
                !schedule.executorOnline ? 'offline' : '',
              ]
                .filter(Boolean)
                .join(' ');

              return (
                <button
                  key={schedule.id}
                  type="button"
                  role="listitem"
                  className={`nara-thread-row nara-auto-row ${active ? 'active' : ''}`}
                  onClick={() => onSelectSchedule(schedule)}
                  title={
                    schedule.executorOnline
                      ? `${formatAutomationDisplayName(schedule.name, t)} · ${cadence}`
                      : t('automations.action.offlineHint', { device: schedule.executorName })
                  }
                >
                  <div className={iconClass}>
                    <ThreadCrystal running={schedule.running} />
                    {hasFailed ? (
                      <span className="nara-thread-badge-dot failed" />
                    ) : schedule.unreadCount > 0 ? (
                      <span className="nara-thread-badge-dot unread" />
                    ) : null}
                  </div>
                  <div className="nara-thread-body">
                    <div className="nara-thread-title-row">
                      <div className="nara-thread-title">{formatAutomationDisplayName(schedule.name, t)}</div>
                      <ScheduleClock paused={schedule.status !== 'active'} />
                    </div>
                    <div className="nara-auto-row-sub">
                      <span className="nara-auto-row-cadence">{subtitle}</span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
        {isMobile && onCreate && templateDevice && !effectiveQuery && (
          <TemplateCards deviceId={templateDevice} onSelect={onCreate} />
        )}
      </div>

      {sidebarBottomSlot}
      {!isMobile && desktopChrome && <DesktopSidebarFooter chrome={desktopChrome} />}

      {isMobile && mobileChrome && (
        <MobileDrawerDock
          {...mobileChrome}
          searchInputRef={searchInputRef}
          onSubmitSearch={() => {
            if (visibleSchedules[0]) onSelectSchedule(visibleSchedules[0]);
          }}
          onFocusFirstResult={() => Boolean(focusFirstThreadListRow(listRef.current))}
        />
      )}
    </aside>
  );
}
