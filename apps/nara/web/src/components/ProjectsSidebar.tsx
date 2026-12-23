import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FolderPlus, LayoutGrid, PanelLeftClose, Search, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { filterProjects, type ProjectSummary } from '../projects';
import { formatRelativeScheduleTime } from '../schedules';
import { focusFirstThreadListRow, handleThreadListKeyDown } from '../threadListNavigation';
import { useMinuteClock } from '../useMinuteClock';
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
import { ProjectIcon } from './ProjectIcon';

export function ProjectsSidebar({
  projects,
  selectedProjectId,
  loading,
  canCreate,
  shortcuts,
  isMobile = false,
  mobileChrome,
  desktopChrome,
  sidebarBottomSlot,
  onToggleSidebar,
  onShowOverview,
  onSelectProject,
  onNewProject,
}: {
  projects: readonly ProjectSummary[];
  selectedProjectId: string | null;
  loading: boolean;
  canCreate: boolean;
  shortcuts: { toggleSidebar: string };
  isMobile?: boolean;
  mobileChrome?: MobileDrawerChromeProps;
  desktopChrome?: DesktopSidebarChromeProps;
  sidebarBottomSlot?: ReactNode;
  onToggleSidebar: () => void;
  onShowOverview: () => void;
  onSelectProject: (project: ProjectSummary) => void;
  onNewProject: () => void;
}) {
  const { t } = useI18n();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const now = useMinuteClock();

  useEffect(() => {
    if (searchOpen || (isMobile && mobileChrome?.searchOpen)) searchInputRef.current?.focus();
  }, [searchOpen, isMobile, mobileChrome?.searchOpen]);

  const query = isMobile ? (mobileChrome?.searchQuery ?? '') : searchOpen ? searchQuery : '';
  const visible = useMemo(() => filterProjects(projects, query), [projects, query]);
  const translate = t as (key: string, params?: Record<string, string | number>) => string;
  const hideSidebarLabel = t('nav.hideSidebar', { shortcut: shortcuts.toggleSidebar });
  const toggleSearch = () =>
    setSearchOpen((open) => {
      if (open) setSearchQuery('');
      return !open;
    });
  const newProjectButton = (
    <button
      type="button"
      className="nara-icon-btn"
      disabled={!canCreate}
      onClick={onNewProject}
      title={t('projects.new')}
      aria-label={t('projects.new')}
    >
      <FolderPlus size={15} />
    </button>
  );

  return (
    <aside className={`nara-sidebar ${isMobile ? 'is-mobile' : ''}`} aria-label={t('projects.title')}>
      {isMobile && mobileChrome ? (
        <MobileDrawerHeader {...mobileChrome} title={t('projects.title')} />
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
            {newProjectButton}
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
                placeholder={t('projects.searchPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (searchQuery) setSearchQuery('');
                    else setSearchOpen(false);
                  } else if (e.key === 'Enter' && visible[0]) {
                    e.preventDefault();
                    onSelectProject(visible[0]);
                  } else if (e.key === 'ArrowDown' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
                    if (focusFirstThreadListRow(listRef.current)) e.preventDefault();
                  }
                }}
              />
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

      <div
        ref={listRef}
        className="nara-thread-list"
        role="list"
        onKeyDown={(e) => handleThreadListKeyDown(e, {})}
      >
        <button
          type="button"
          role="listitem"
          className={`nara-thread-row nara-project-row ${selectedProjectId ? '' : 'active'}`}
          onClick={onShowOverview}
        >
          <div className="nara-thread-icon-wrap">
            <LayoutGrid size={13} strokeWidth={1.85} />
          </div>
          <div className="nara-thread-body">
            <div className="nara-thread-title">{t('projects.overview')}</div>
          </div>
        </button>

        {visible.length === 0 ? (
          <div className="nara-empty-muted">
            {loading && projects.length === 0
              ? t('projects.loading')
              : query.trim()
                ? t('projects.emptyFiltered')
                : t('projects.empty')}
          </div>
        ) : (
          <div className="nara-project-group expanded">
            <div className="nara-group-header nara-group-header-static">
              <span className="nara-group-title-wrap">
                <span className="nara-group-label">{t('projects.title')}</span>
              </span>
              <span className="nara-group-rule" aria-hidden="true" />
              <span className="nara-group-meta">
                <span className="nara-group-count">{visible.length}</span>
              </span>
              {desktopChrome && newProjectButton}
            </div>
            {visible.map((project) => {
              const lastActive = formatRelativeScheduleTime(project.lastActiveAt, translate, now);
              return (
                <button
                  key={project.id}
                  type="button"
                  role="listitem"
                  className={`nara-thread-row nara-project-row ${project.id === selectedProjectId ? 'active' : ''}`}
                  onClick={() => onSelectProject(project)}
                  title={project.dir}
                >
                  <ProjectIcon
                    icon={project.icon}
                    name={project.name}
                    deviceId={project.deviceId}
                    dir={project.dir}
                    size={22}
                  />
                  <div className="nara-thread-body">
                    <div className="nara-thread-title">{project.name}</div>
                    <div className="nara-auto-row-sub">
                      <span className="nara-auto-row-cadence">
                        {lastActive ? `${project.deviceName} · ${lastActive}` : project.deviceName}
                      </span>
                    </div>
                  </div>
                  {project.runningCount > 0 ? (
                    <span className="nara-working-light" aria-hidden="true" />
                  ) : project.needsYouCount > 0 ? (
                    <span className="nara-needs-dot" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {sidebarBottomSlot}
      {!isMobile && desktopChrome && <DesktopSidebarFooter chrome={desktopChrome} />}

      {isMobile && mobileChrome && (
        <MobileDrawerDock
          {...mobileChrome}
          searchInputRef={searchInputRef}
          onSubmitSearch={() => {
            if (visible[0]) onSelectProject(visible[0]);
          }}
          onFocusFirstResult={() => Boolean(focusFirstThreadListRow(listRef.current))}
        />
      )}
    </aside>
  );
}
