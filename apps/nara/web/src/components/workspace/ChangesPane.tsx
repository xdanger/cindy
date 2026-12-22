import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  CloudOff,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
} from 'lucide-react';
import { formatCompactAge } from '../../compactTime';
import type { DesktopMediaContext } from '../../desktopMedia';
import { resolveFilePreviewTarget, type FilePreviewTarget } from '../../filePreview';
import { useI18n, type MessageKey } from '../../i18n';
import type { TurnFileDiff } from '../../net/gitReview';
import {
  classifyChangesError,
  readBranchChanges,
  readCommitFiles,
  readCommits,
  readFileDiff,
  readUncommittedChanges,
  type BranchInfo,
  type ChangedFile,
  type ChangesUnavailable,
  type CommitEntry,
} from '../../workspace/changes';
import { joinWorkdir } from '../../workspace/files';
import { useSilentResource } from '../../workspace/useSilentResource';
import { Reveal } from '../Reveal';
import { ChangeStats, ChangeStatusMark, SplitPath } from './ChangeMarks';
import { FileDiffBody } from './DiffLines';
import { WorkspaceLoading, WorkspaceNotice } from './WorkspaceNotice';

type ChangesView = 'uncommitted' | 'branch' | 'commits';

const VIEWS: ReadonlyArray<{ id: ChangesView; label: MessageKey }> = [
  { id: 'uncommitted', label: 'workspace.changes.uncommitted' },
  { id: 'branch', label: 'workspace.changes.branch' },
  { id: 'commits', label: 'workspace.changes.commits' },
];

const UNAVAILABLE_LABELS: Record<ChangesUnavailable, MessageKey> = {
  'non-git': 'workspace.changes.nonGit',
  'no-base': 'workspace.changes.noBase',
  oversize: 'workspace.changes.oversize',
  unsupported: 'workspace.unsupported',
  failed: 'workspace.changes.failed',
};

const AUTO_OPEN_LINES = 240;

interface PaneMemory {
  view: ChangesView;
  baseRef: string | null;
  toggled: Map<string, boolean>;
  scrollTop: number;
}

const paneMemory = new Map<string, PaneMemory>();

function memoryFor(threadKey: string): PaneMemory {
  let memory = paneMemory.get(threadKey);
  if (!memory) {
    memory = { view: 'uncommitted', baseRef: null, toggled: new Map(), scrollTop: 0 };
    paneMemory.set(threadKey, memory);
  }
  return memory;
}

export interface ChangesPaneProps {
  deviceId: string;
  sessionId: string;
  workingDir: string | null;
  online: boolean;
  running: boolean;
  mediaContext: DesktopMediaContext;
  onOpenFile: (target: FilePreviewTarget) => void;
}

function autoOpened(files: readonly ChangedFile[]): ReadonlySet<string> {
  const open = new Set<string>();
  let lines = 0;
  for (const file of files) {
    if (!file.diff || file.diff.isBinary) continue;
    const size = file.additions + file.deletions;
    if (open.size > 0 && lines + size > AUTO_OPEN_LINES) continue;
    lines += size;
    open.add(file.key);
  }
  return open;
}

function BranchChip({ branch }: { branch: BranchInfo }) {
  const { t } = useI18n();
  const parts = [
    branch.name,
    branch.ahead > 0 ? t('workspace.changes.ahead', { count: branch.ahead }) : null,
    branch.behind > 0 ? t('workspace.changes.behind', { count: branch.behind }) : null,
  ].filter(Boolean);
  return (
    <span className="nara-ws-branch" title={parts.join(' · ')}>
      <GitBranch size={12} aria-hidden="true" />
      <span className="nara-ws-branch-name">{branch.name}</span>
      {branch.ahead > 0 && (
        <span className="nara-ws-divergence">
          <ArrowUp size={10} aria-hidden="true" />
          {branch.ahead}
        </span>
      )}
      {branch.behind > 0 && (
        <span className="nara-ws-divergence">
          <ArrowDown size={10} aria-hidden="true" />
          {branch.behind}
        </span>
      )}
    </span>
  );
}

function LazyFileDiff({
  file,
  load,
}: {
  file: ChangedFile;
  load: (file: ChangedFile) => Promise<TurnFileDiff | null>;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<{ diff: TurnFileDiff | null; failed: boolean }>({
    diff: null,
    failed: false,
  });
  const [attempt, setAttempt] = useState(0);
  const { additions, deletions } = file;
  useEffect(() => {
    let cancelled = false;
    setState((prev) => ({ ...prev, failed: false }));
    load(file).then(
      (diff) => {
        if (!cancelled) setState({ diff, failed: diff === null });
      },
      () => {
        if (!cancelled) setState((prev) => ({ ...prev, failed: true }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [file.key, additions, deletions, attempt, load]);
  if (state.diff) return <FileDiffBody diff={state.diff} />;
  if (state.failed) {
    return (
      <WorkspaceNotice onRetry={() => setAttempt((value) => value + 1)}>
        {t('turnChanges.diffUnavailable')}
      </WorkspaceNotice>
    );
  }
  return <WorkspaceLoading label={t('turnChanges.loadingDiff')} />;
}

function ChangedFileCard({
  file,
  open,
  onToggle,
  onOpen,
  loadDiff,
}: {
  file: ChangedFile;
  open: boolean;
  onToggle: () => void;
  onOpen: (() => void) | null;
  loadDiff: (file: ChangedFile) => Promise<TurnFileDiff | null>;
}) {
  const { t } = useI18n();
  return (
    <section className={`nara-ws-file${open ? ' is-open' : ''}`} data-change-key={file.key}>
      <div className="nara-ws-file-head">
        <button
          type="button"
          className="nara-ws-file-toggle"
          aria-expanded={open}
          title={file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path}
          onClick={onToggle}
        >
          <ChevronRight
            size={12}
            className={`nara-syscard-chevron ${open ? 'is-open' : ''}`}
            aria-hidden="true"
          />
          <ChangeStatusMark status={file.status} conflicted={file.conflicted} />
          <SplitPath path={file.path} oldPath={file.oldPath} />
          {file.source === 'staged' && (
            <span
              className="nara-ws-staged"
              role="img"
              title={t('workspace.changes.staged')}
              aria-label={t('workspace.changes.staged')}
            >
              <Check size={11} strokeWidth={2.5} aria-hidden="true" />
            </span>
          )}
          <ChangeStats additions={file.additions} deletions={file.deletions} />
        </button>
        {onOpen && (
          <button
            type="button"
            className="nara-icon-btn nara-ws-file-open"
            title={t('turnChanges.openFile')}
            aria-label={t('turnChanges.openFile')}
            onClick={onOpen}
          >
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      <Reveal open={open}>
        {file.diff ? <FileDiffBody diff={file.diff} /> : <LazyFileDiff file={file} load={loadDiff} />}
      </Reveal>
    </section>
  );
}

function CommitRow({
  commit,
  open,
  onToggle,
  deviceId,
  sessionId,
  online,
  renderFiles,
}: {
  commit: CommitEntry;
  open: boolean;
  onToggle: () => void;
  deviceId: string;
  sessionId: string;
  online: boolean;
  renderFiles: (files: readonly ChangedFile[], commitOid: string) => ReactNode;
}) {
  const { t, locale } = useI18n();
  const resource = useSilentResource<ChangedFile[]>({
    key: `commit:${deviceId}:${sessionId}:${commit.oid}`,
    load: () => readCommitFiles(deviceId, sessionId, commit.oid),
    enabled: online && open,
  });
  return (
    <section className={`nara-ws-commit${open ? ' is-open' : ''}`}>
      <button type="button" className="nara-ws-commit-head" aria-expanded={open} onClick={onToggle}>
        <ChevronRight
          size={12}
          className={`nara-syscard-chevron ${open ? 'is-open' : ''}`}
          aria-hidden="true"
        />
        <span className="nara-ws-commit-title" title={commit.title}>
          {commit.title}
        </span>
        <code className="nara-ws-commit-oid">{commit.shortOid}</code>
        {commit.authorTime > 0 && (
          <time
            dateTime={new Date(commit.authorTime).toISOString()}
            title={new Date(commit.authorTime).toLocaleString(locale)}
          >
            {formatCompactAge(commit.authorTime, Date.now(), t)}
          </time>
        )}
      </button>
      <Reveal open={open}>
        <div className="nara-ws-commit-files">
          {resource.data ? (
            resource.data.length > 0 ? (
              renderFiles(resource.data, commit.oid)
            ) : (
              <WorkspaceNotice>{t('turnChanges.emptyDiff')}</WorkspaceNotice>
            )
          ) : resource.error ? (
            <WorkspaceNotice onRetry={resource.refresh}>
              {t(UNAVAILABLE_LABELS[classifyChangesError(resource.error)])}
            </WorkspaceNotice>
          ) : (
            <WorkspaceLoading label={t('turnChanges.loadingDiff')} />
          )}
        </div>
      </Reveal>
    </section>
  );
}

export function ChangesPane({
  deviceId,
  sessionId,
  workingDir,
  online,
  running,
  mediaContext,
  onOpenFile,
}: ChangesPaneProps) {
  const { t, tp } = useI18n();
  const threadKey = `${deviceId}:${sessionId}`;
  const memory = memoryFor(threadKey);
  const [view, setView] = useState<ChangesView>(memory.view);
  const [baseRef, setBaseRef] = useState<string | null>(memory.baseRef);
  const [, setToggleRevision] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  memory.view = view;
  memory.baseRef = baseRef;

  const uncommitted = useSilentResource({
    key: `uncommitted:${threadKey}`,
    load: () => readUncommittedChanges(deviceId, sessionId),
    enabled: online,
    running,
    pollWhileRunning: view === 'uncommitted',
  });
  const branch = useSilentResource({
    key: view === 'branch' ? `branch:${threadKey}:${baseRef ?? ''}` : null,
    load: () => readBranchChanges(deviceId, sessionId, baseRef),
    enabled: online && view === 'branch',
    running,
  });
  const commits = useSilentResource({
    key: view === 'commits' ? `commits:${threadKey}` : null,
    load: () => readCommits(deviceId, sessionId),
    enabled: online && view === 'commits',
    running,
  });

  const active = view === 'uncommitted' ? uncommitted : view === 'branch' ? branch : commits;
  const files = view === 'uncommitted' ? uncommitted.data?.files : view === 'branch' ? branch.data?.files : undefined;
  const branchInfo = uncommitted.data?.branch ?? branch.data?.branch ?? commits.data?.branch ?? null;
  const root = active.data?.root ?? uncommitted.data?.root ?? workingDir;
  const unavailable: ChangesUnavailable | null =
    active.data?.unavailable ?? (!active.data && active.error ? classifyChangesError(active.error) : null);
  const repositoryMissing = uncommitted.data?.unavailable === 'non-git' || unavailable === 'unsupported';
  const openByDefault = useMemo(() => autoOpened(files ?? []), [files]);

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = memory.scrollTop;
  }, [memory]);

  const isOpen = (key: string, fallback: boolean) => memory.toggled.get(key) ?? fallback;
  const setOpen = (key: string, open: boolean) => {
    memory.toggled.set(key, open);
    setToggleRevision((value) => value + 1);
  };

  const loadWorkingDiff = useCallback(
    (file: ChangedFile) => readFileDiff(deviceId, sessionId, file, { branchBaseRef: baseRef }),
    [deviceId, sessionId, baseRef],
  );
  const commitLoadersRef = useRef(new Map<string, typeof loadWorkingDiff>());
  const loadCommitDiff = (commitOid: string) => {
    const loaderKey = `${threadKey}:${commitOid}`;
    let loader = commitLoadersRef.current.get(loaderKey);
    if (!loader) {
      loader = (file) => readFileDiff(deviceId, sessionId, file, { commitOid });
      commitLoadersRef.current.set(loaderKey, loader);
    }
    return loader;
  };

  const renderFiles = (rows: readonly ChangedFile[], commitOid?: string) => {
    const defaults = commitOid ? autoOpened(rows) : openByDefault;
    return rows.map((file) => {
      const stateKey = commitOid ? `${commitOid}:${file.key}` : file.key;
      const open = isOpen(stateKey, defaults.has(file.key));
      const target =
        root && file.status !== 'deleted'
          ? resolveFilePreviewTarget(joinWorkdir(root, file.path), mediaContext)
          : null;
      return (
        <ChangedFileCard
          key={stateKey}
          file={file}
          open={open}
          onToggle={() => setOpen(stateKey, !open)}
          onOpen={target ? () => onOpenFile(target) : null}
          loadDiff={commitOid ? loadCommitDiff(commitOid) : loadWorkingDiff}
        />
      );
    });
  };

  const revealFile = (file: ChangedFile) => {
    setOpen(file.key, true);
    requestAnimationFrame(() => {
      const row = [...(scrollRef.current?.querySelectorAll<HTMLElement>('[data-change-key]') ?? [])].find(
        (element) => element.dataset.changeKey === file.key,
      );
      row?.scrollIntoView({ block: 'start' });
    });
  };

  const anyOpen = files?.some((file) => isOpen(file.key, openByDefault.has(file.key))) ?? false;
  const additions = files?.reduce((sum, file) => sum + file.additions, 0) ?? 0;
  const deletions = files?.reduce((sum, file) => sum + file.deletions, 0) ?? 0;
  const uncommittedCount = uncommitted.data?.files.length ?? 0;
  const candidates = branch.data?.candidates ?? [];
  const selectedBase = baseRef ?? branch.data?.baseRef ?? '';

  if (repositoryMissing) {
    return (
      <div className="nara-ws-pane">
        <WorkspaceNotice icon={<FolderGit2 size={20} />}>
          {t(UNAVAILABLE_LABELS[unavailable === 'unsupported' ? 'unsupported' : 'non-git'])}
        </WorkspaceNotice>
      </div>
    );
  }

  return (
    <div className="nara-ws-pane">
      <div className="nara-ws-bar">
        <div className="nara-ws-segmented" role="tablist" aria-label={t('workspace.changes.title')}>
          {VIEWS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={view === item.id}
              className={`nara-ws-segment${view === item.id ? ' is-on' : ''}`}
              onClick={() => {
                if (item.id === view) return;
                memory.scrollTop = 0;
                if (scrollRef.current) scrollRef.current.scrollTop = 0;
                setView(item.id);
              }}
            >
              {t(item.label)}
              {item.id === 'uncommitted' && uncommittedCount > 0 && (
                <span className="nara-ws-segment-count">{uncommittedCount}</span>
              )}
            </button>
          ))}
        </div>
        <div className="nara-ws-bar-meta">
          {!online && (
            <span
              className="nara-ws-offline"
              role="img"
              title={t('remoteDesktop.offline')}
              aria-label={t('remoteDesktop.offline')}
            >
              <CloudOff size={13} aria-hidden="true" />
            </span>
          )}
          {branchInfo && <BranchChip branch={branchInfo} />}
          {view === 'branch' && candidates.length > 1 && (
            <label className="nara-ws-base">
              <span aria-hidden="true">←</span>
              <select
                value={selectedBase}
                aria-label={t('workspace.changes.compareWith')}
                title={t('workspace.changes.compareWith')}
                onChange={(event) => setBaseRef(event.target.value)}
              >
                {!candidates.some((candidate) => candidate.refName === selectedBase) && (
                  <option value={selectedBase}>{selectedBase}</option>
                )}
                {candidates.map((candidate) => (
                  <option key={candidate.refName} value={candidate.refName}>
                    {candidate.shortName}
                  </option>
                ))}
              </select>
            </label>
          )}
          {files && files.length > 0 && (
            <>
              <ChangeStats additions={additions} deletions={deletions} />
              <button
                type="button"
                className="nara-icon-btn"
                title={t(anyOpen ? 'workspace.changes.collapseAll' : 'workspace.changes.expandAll')}
                aria-label={t(anyOpen ? 'workspace.changes.collapseAll' : 'workspace.changes.expandAll')}
                onClick={() => {
                  for (const file of files) memory.toggled.set(file.key, !anyOpen);
                  setToggleRevision((value) => value + 1);
                }}
              >
                {anyOpen ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
              </button>
            </>
          )}
        </div>
      </div>

      <div className="nara-ws-split">
        {files && files.length > 1 && !unavailable && (
          <nav
            className="nara-ws-index"
            aria-label={tp(files.length, 'turnChanges.filesOne', 'turnChanges.filesOther', {
              count: files.length,
            })}
          >
            {files.map((file) => (
              <button
                key={file.key}
                type="button"
                className="nara-ws-index-row"
                title={file.path}
                onClick={() => revealFile(file)}
              >
                <ChangeStatusMark status={file.status} conflicted={file.conflicted} />
                <SplitPath path={file.path} />
              </button>
            ))}
          </nav>
        )}
        <div
          ref={scrollRef}
          className="nara-ws-scroll"
          onScroll={(event) => {
            memory.scrollTop = event.currentTarget.scrollTop;
          }}
        >
          {unavailable ? (
            <WorkspaceNotice
              icon={<GitBranch size={20} />}
              onRetry={unavailable === 'failed' && online ? active.refresh : undefined}
            >
              {t(UNAVAILABLE_LABELS[unavailable])}
            </WorkspaceNotice>
          ) : !active.data ? (
            online ? (
              <WorkspaceLoading label={t('turnChanges.loadingDiff')} />
            ) : (
              <WorkspaceNotice icon={<CloudOff size={20} />}>{t('remoteDesktop.offline')}</WorkspaceNotice>
            )
          ) : view === 'commits' ? (
            commits.data && commits.data.commits.length > 0 ? (
              commits.data.commits.map((commit) => {
                const open = isOpen(`commit:${commit.oid}`, false);
                return (
                  <CommitRow
                    key={commit.oid}
                    commit={commit}
                    open={open}
                    onToggle={() => setOpen(`commit:${commit.oid}`, !open)}
                    deviceId={deviceId}
                    sessionId={sessionId}
                    online={online}
                    renderFiles={renderFiles}
                  />
                );
              })
            ) : (
              <WorkspaceNotice icon={<GitCommitHorizontal size={20} />}>
                {t('workspace.changes.noCommits')}
              </WorkspaceNotice>
            )
          ) : files && files.length > 0 ? (
            renderFiles(files)
          ) : (
            <WorkspaceNotice icon={<Check size={20} />}>{t('workspace.changes.clean')}</WorkspaceNotice>
          )}
        </div>
      </div>
    </div>
  );
}
