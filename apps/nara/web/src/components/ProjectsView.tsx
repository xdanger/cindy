import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Archive,
  Bell,
  BellOff,
  Check,
  FolderClosed,
  FolderPlus,
  MessageSquare,
  Pencil,
  Search,
  SquarePen,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { formatTaskTitle } from '../taskOps/taskTitle';
import { filterProjects, type ProjectSummary } from '../projects';
import { hasRunningTurn } from '../pluginPageActivity';
import { formatRelativeScheduleTime } from '../schedules';
import { getThreadRecencyTimestamp } from '../threadFilters';
import { useMinuteClock } from '../useMinuteClock';
import { formatWorkdirDisplay } from './ComposerPickers';
import { isImeComposing } from '../ime';
import { ActionModal } from './ActionModal';
import { ProjectError } from './ProjectError';
import { ProjectIcon } from './ProjectIcon';

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Threads touched per day as bars; the tallest day fills the height. */
function ProjectActivity({ activity, label }: { activity: readonly number[]; label: string }) {
  const peak = Math.max(1, ...activity);
  return (
    <span className="nara-project-spark" role="img" aria-label={label} title={label}>
      {activity.map((count, index) => (
        <span
          key={index}
          className={`nara-project-spark-bar${count > 0 ? ' has-activity' : ''}`}
          style={{ height: `${count > 0 ? Math.max(18, Math.round((count / peak) * 100)) : 8}%` }}
        />
      ))}
    </span>
  );
}

function ProjectStatus({ project }: { project: ProjectSummary }) {
  if (project.runningCount > 0) return <span className="nara-working-light" aria-hidden="true" />;
  if (project.needsYouCount > 0) return <span className="nara-needs-dot" aria-hidden="true" />;
  return null;
}

function RemoveProjectModal({
  project,
  onClose,
  onRemoved,
}: {
  project: ProjectSummary;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.removeRunnerProject(project.deviceId, project.dir);
      onRemoved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <ActionModal
      title={t('projects.removeModal.title', { project: project.name })}
      titleId="nara-remove-project-title"
      onClose={onClose}
      closeLabel={t('newThread.close')}
      closeDisabled={busy}
      initialFocusRef={cancelRef}
      footer={
        <>
          <button ref={cancelRef} type="button" className="nara-btn-ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="nara-btn-danger" disabled={busy} onClick={() => void remove()}>
            {busy && <span className="nara-working-light" aria-hidden="true" />}
            {t('projects.remove')}
          </button>
        </>
      }
    >
      <p className="nara-action-modal-desc">
        {t('projects.removeModal.body', { device: project.deviceName })}
      </p>
      {error && <ProjectError message={error} />}
    </ActionModal>
  );
}

function ProjectDetail({
  project,
  now,
  onOpenThread,
  onNewThread,
  onArchiveFinished,
  onChanged,
  onRemoved,
  renderHeader,
}: {
  project: ProjectSummary;
  now: number;
  onOpenThread: (threadId: string) => void;
  onNewThread: (project: ProjectSummary) => void;
  onArchiveFinished?: (project: ProjectSummary) => void;
  onChanged: (deviceId: string) => void;
  onRemoved: () => void;
  renderHeader: (title: ReactNode, controls: ReactNode) => ReactNode;
}) {
  const { t, tp } = useI18n();
  const translate = t as Translate;
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [saving, setSaving] = useState<'name' | 'mute' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (renaming) nameInputRef.current?.select();
  }, [renaming]);

  const save = async (kind: 'name' | 'mute', patch: { name?: string; muted?: boolean }) => {
    if (saving) return;
    setSaving(kind);
    setError(null);
    try {
      await api.saveRunnerProject(project.deviceId, { dir: project.dir, ...patch });
      onChanged(project.deviceId);
      setRenaming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(null);
    }
  };

  const submitName = () => {
    const next = draftName.trim();
    // An unchanged name, or clearing one that was never set, has nothing to save.
    if (next === (project.alias ?? '') || (!next && !project.alias) || next === project.name) {
      setRenaming(false);
      return;
    }
    void save('name', { name: next });
  };

  const online = project.deviceOnline;
  const whenOffline = (label: string) =>
    online ? label : t('threads.offlineTooltip', { title: label, device: project.deviceName });
  const muteLabel = project.muted ? t('projects.unmute') : t('projects.mute');
  const removeLabel = project.threads.length > 0 ? t('projects.removeBlocked') : t('projects.remove');
  const lastActive = formatRelativeScheduleTime(project.lastActiveAt, translate, now);

  const title = renaming ? (
    <form
      className="nara-project-rename"
      onSubmit={(e) => {
        e.preventDefault();
        submitName();
      }}
    >
      <input
        ref={nameInputRef}
        className="nara-input nara-project-rename-input"
        value={draftName}
        maxLength={80}
        disabled={saving === 'name'}
        placeholder={formatWorkdirDisplay(project.dir).basename}
        aria-label={t('projects.rename')}
        onChange={(e) => setDraftName(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e) || e.key !== 'Escape') return;
          e.preventDefault();
          e.stopPropagation();
          setRenaming(false);
        }}
      />
      <button
        type="submit"
        className="nara-icon-btn"
        disabled={saving === 'name'}
        title={t('projects.saveName')}
        aria-label={t('projects.saveName')}
      >
        {saving === 'name' ? <span className="nara-working-light" aria-hidden="true" /> : <Check size={14} />}
      </button>
    </form>
  ) : (
    <h1 className="nara-auto-header-title" title={project.name}>
      {project.name}
    </h1>
  );

  const controls = (
    <div className="nara-auto-header-controls nara-project-controls">
      {project.canRename && !renaming && (
        <button
          type="button"
          className="nara-icon-btn"
          disabled={!online}
          onClick={() => {
            setDraftName(project.alias ?? project.name);
            setRenaming(true);
          }}
          title={whenOffline(t('projects.rename'))}
          aria-label={t('projects.rename')}
        >
          <Pencil size={14} />
        </button>
      )}
      {project.canMute && (
        <button
          type="button"
          className={`nara-icon-btn ${project.muted ? 'active' : ''}`}
          disabled={!online || saving !== null}
          aria-pressed={project.muted}
          onClick={() => void save('mute', { muted: !project.muted })}
          title={whenOffline(muteLabel)}
          aria-label={muteLabel}
        >
          {saving === 'mute' ? (
            <span className="nara-working-light" aria-hidden="true" />
          ) : project.muted ? (
            <BellOff size={14} />
          ) : (
            <Bell size={14} />
          )}
        </button>
      )}
      {onArchiveFinished && project.threads.some((thread) => !hasRunningTurn(thread)) && (
        <button
          type="button"
          className="nara-icon-btn"
          disabled={!online}
          onClick={() => onArchiveFinished(project)}
          title={whenOffline(t('taskBulk.project'))}
          aria-label={t('taskBulk.project')}
        >
          <Archive size={14} />
        </button>
      )}
      {project.listed && (
        <button
          type="button"
          className="nara-icon-btn nara-icon-btn-danger"
          disabled={!online || project.threads.length > 0}
          onClick={() => setRemoving(true)}
          title={whenOffline(removeLabel)}
          aria-label={t('projects.remove')}
        >
          <Trash2 size={14} />
        </button>
      )}
      <button
        type="button"
        className="nara-icon-btn"
        disabled={!online || project.folderMissing}
        onClick={() => onNewThread(project)}
        title={whenOffline(t('threads.newThreadInProject', { project: project.name }))}
        aria-label={t('threads.newThreadInProject', { project: project.name })}
      >
        <SquarePen size={14} />
      </button>
    </div>
  );

  return (
    <>
      {renderHeader(
        <>
          <ProjectIcon
            icon={project.icon}
            name={project.name}
            deviceId={project.deviceId}
            dir={project.dir}
            size={22}
          />
          {title}
          <ProjectStatus project={project} />
        </>,
        controls,
      )}

      <div className="nara-auto-detail-scroll">
        <div className="nara-auto-detail-column">
          {error && <ProjectError message={error} />}

          <section className="nara-auto-section nara-project-facts">
            <span
              className={`nara-meta-chip nara-meta-project${project.folderMissing ? ' is-missing' : ''}`}
              title={project.folderMissing ? t('projects.folderMissing') : project.dir}
            >
              <FolderClosed size={12} style={{ flexShrink: 0 }} />
              <span className="nara-project-path">{formatWorkdirDisplay(project.dir).shortPath}</span>
            </span>
            <span
              className="nara-meta-chip bordered nara-meta-device"
              title={t('thread.deviceMeta', { device: project.deviceName })}
            >
              <span className={`nara-dot ${online ? 'online' : ''}`} />
              <span>{project.deviceName}</span>
            </span>
            {lastActive && <span className="nara-project-fact-muted">{lastActive}</span>}
          </section>

          <section className="nara-auto-section">
            <div className="nara-auto-section-head">
              <h2 className="nara-auto-section-title">{t('projects.activity')}</h2>
            </div>
            <div className="nara-project-activity-card">
              <ProjectActivity activity={project.activity} label={t('projects.activityLabel')} />
              <div className="nara-project-stats">
                <span>{tp(project.threads.length, 'projects.threadCountOne', 'projects.threadCountOther')}</span>
                {project.runningCount > 0 && (
                  <span className="nara-project-stat-running">
                    <span className="nara-working-light" aria-hidden="true" />
                    {t('projects.runningCount', { count: project.runningCount })}
                  </span>
                )}
                {project.needsYouCount > 0 && (
                  <span className="nara-project-stat-needs">
                    <span className="nara-needs-dot" aria-hidden="true" />
                    {t('projects.needsYouCount', { count: project.needsYouCount })}
                  </span>
                )}
              </div>
            </div>
          </section>

          <section className="nara-auto-section">
            <div className="nara-auto-section-head">
              <h2 className="nara-auto-section-title">{t('projects.threads')}</h2>
            </div>
            {project.threads.length === 0 ? (
              <div className="nara-empty-muted">{t('projects.noThreads')}</div>
            ) : (
              <div className="nara-project-thread-list" role="list">
                {project.threads.map((thread) => (
                  <button
                    key={thread.id}
                    type="button"
                    role="listitem"
                    className="nara-project-thread-row"
                    onClick={() => onOpenThread(thread.id)}
                  >
                    <span className="nara-project-thread-glyph" aria-hidden="true">
                      {thread.running ? (
                        <span className="nara-working-light" />
                      ) : thread.needsYou ? (
                        <span className="nara-needs-dot" />
                      ) : (
                        <MessageSquare size={13} strokeWidth={1.85} />
                      )}
                    </span>
                    <span className="nara-project-thread-body">
                      <span className="nara-project-thread-title">
                        {formatTaskTitle(thread, project.threads, t)}
                      </span>
                      {thread.preview && <span className="nara-project-thread-preview">{thread.preview}</span>}
                    </span>
                    <span className="nara-project-fact-muted">
                      {formatRelativeScheduleTime(getThreadRecencyTimestamp(thread), translate, now)}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {project.threadsPartial && (
              <div className="nara-project-fact-muted nara-project-threads-partial">
                {t('projects.threadsPartial')}
              </div>
            )}
          </section>
        </div>
      </div>

      {removing && (
        <RemoveProjectModal
          project={project}
          onClose={() => setRemoving(false)}
          onRemoved={() => {
            onChanged(project.deviceId);
            onRemoved();
          }}
        />
      )}
    </>
  );
}

export function ProjectsView({
  projects,
  selectedProjectId,
  selectedDevice = 'answered',
  loading,
  canCreate,
  isMobile = false,
  leadingControl,
  onShowOverview,
  onSelectProject,
  onNewProject,
  onOpenThread,
  onNewThread,
  onArchiveFinished,
  onChanged,
}: {
  projects: readonly ProjectSummary[];
  selectedProjectId: string | null;
  /**
   * How far the selected project's device is from having answered: only a device that has
   * `answered` can say a project is gone.
   */
  selectedDevice?: 'answered' | 'pending' | 'unreachable';
  loading: boolean;
  canCreate: boolean;
  isMobile?: boolean;
  leadingControl?: ReactNode;
  onShowOverview: () => void;
  onSelectProject: (project: ProjectSummary) => void;
  onNewProject: () => void;
  onOpenThread: (threadId: string) => void;
  onNewThread: (project: ProjectSummary) => void;
  onArchiveFinished?: (project: ProjectSummary) => void;
  /** A device's projects changed here; its list should be read again. */
  onChanged: (deviceId: string) => void;
}) {
  const { t, tp } = useI18n();
  const translate = t as Translate;
  const now = useMinuteClock();
  const [query, setQuery] = useState('');
  const selected = useMemo(
    () => (selectedProjectId ? (projects.find((project) => project.id === selectedProjectId) ?? null) : null),
    [projects, selectedProjectId],
  );
  const visible = useMemo(() => filterProjects(projects, query), [projects, query]);

  const renderHeader = (title: ReactNode, controls: ReactNode) =>
    isMobile ? (
      <header className="nara-mobile-topbar">
        <div className="nara-mobile-topbar-left">
          {leadingControl}
          <div className="nara-auto-header-title-wrap">{title}</div>
        </div>
        <div className="nara-mobile-topbar-right">{controls}</div>
      </header>
    ) : (
      <header className="nara-tabbar">
        <div className="nara-tabbar-left">
          {leadingControl && (
            <div className="nara-tabbar-leading">
              {leadingControl}
              <span className="nara-tabbar-sep" aria-hidden="true" />
            </div>
          )}
          <div className="nara-auto-header-title-wrap">{title}</div>
        </div>
        <div className="nara-tabbar-meta">{controls}</div>
      </header>
    );

  if (selected) {
    return (
      <div className="nara-auto-detail-shell">
        <ProjectDetail
          // A save still on its way belongs to the project it was started for.
          key={selected.id}
          project={selected}
          now={now}
          onOpenThread={onOpenThread}
          onNewThread={onNewThread}
          onArchiveFinished={onArchiveFinished}
          onChanged={onChanged}
          onRemoved={onShowOverview}
          renderHeader={renderHeader}
        />
      </div>
    );
  }

  // A project in the URL that is not listed says why instead of showing every other project.
  const missing = selectedProjectId !== null;

  return (
    <div className="nara-auto-detail-shell">
      {renderHeader(
        <h1 className="nara-auto-header-title">{t('projects.title')}</h1>,
        <div className="nara-auto-header-controls">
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
        </div>,
      )}

      <div className="nara-auto-detail-scroll">
        <div className="nara-auto-detail-column nara-projects-column">
          {missing ? (
            <div className="nara-route-fallback">
              <div className="nara-route-fallback-title">
                {selectedDevice === 'pending' && (
                  <span className="nara-working-light" aria-hidden="true" />
                )}
                {t(
                  selectedDevice === 'answered'
                    ? 'projects.missing'
                    : selectedDevice === 'pending'
                      ? 'projects.loading'
                      : 'projects.unreachable',
                )}
              </div>
              {selectedDevice !== 'pending' && (
                <button type="button" className="nara-btn-secondary" onClick={onShowOverview}>
                  {t('projects.overview')}
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="nara-search-box nara-projects-search">
                <Search size={14} className="nara-search-icon" />
                <input
                  className="nara-search-input"
                  placeholder={t('projects.searchPlaceholder')}
                  aria-label={t('projects.searchPlaceholder')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>

              {visible.length === 0 ? (
                <div className="nara-empty-muted">
                  {loading && projects.length === 0
                    ? t('projects.loading')
                    : query.trim()
                      ? t('projects.emptyFiltered')
                      : t('projects.empty')}
                </div>
              ) : (
                <div className="nara-projects-table" role="list">
                  {visible.map((project) => {
                    const lastActive = formatRelativeScheduleTime(project.lastActiveAt, translate, now);
                    return (
                      <button
                        key={project.id}
                        type="button"
                        role="listitem"
                        className="nara-projects-table-row"
                        onClick={() => onSelectProject(project)}
                      >
                        <ProjectIcon
                          icon={project.icon}
                          name={project.name}
                          deviceId={project.deviceId}
                          dir={project.dir}
                          size={36}
                        />
                        <span className="nara-projects-table-main">
                          <span className="nara-projects-table-name">
                            <span className="nara-projects-table-title">{project.name}</span>
                            <ProjectStatus project={project} />
                            {project.muted && <BellOff size={12} className="nara-projects-table-muted" />}
                          </span>
                          <span className="nara-projects-table-sub" title={project.dir}>
                            <span className={`nara-dot ${project.deviceOnline ? 'online' : ''}`} />
                            <span>
                              {project.deviceName} · {formatWorkdirDisplay(project.dir).shortPath}
                            </span>
                          </span>
                        </span>
                        <span
                          className="nara-projects-table-count"
                          title={tp(project.threads.length, 'projects.threadCountOne', 'projects.threadCountOther')}
                        >
                          <MessageSquare size={13} strokeWidth={1.85} aria-hidden="true" />
                          {project.threads.length}
                          {project.threadsPartial && project.threads.length > 0 ? '+' : ''}
                        </span>
                        <ProjectActivity activity={project.activity} label={t('projects.activityLabel')} />
                        <span className="nara-projects-table-time">{lastActive ?? ''}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
