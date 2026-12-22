import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, X } from 'lucide-react';
import type { DesktopMediaContext } from '../desktopMedia';
import { resolveFilePreviewTarget, type FilePreviewTarget } from '../filePreview';
import { useI18n } from '../i18n';
import type { TurnChangeKind } from '../net/gitReview';
import type { ThreadPrEntry } from '../prStatus';
import { RIGHT_SIDEBAR_MAX_WIDTH, RIGHT_SIDEBAR_MIN_WIDTH } from '../responsive';
import { resolveTagDisplayName } from '../threadContextMenuModel';
import type { ThreadSidebarFile } from '../threadSidebarFiles';
import {
  readCollapsedSidebarSections,
  writeCollapsedSidebarSections,
  type RightSidebarSectionId,
} from '../threadSidebarUsage';
import type { ThreadFeatureTab } from '../threadTabs';
import type { UnifiedThread } from '../types';
import { FileGlyph } from './FileGlyph';
import { SidebarSection } from './SidebarSection';
import { ThreadPrSection } from './ThreadPrSection';
import { ThreadUsageSection, type ThreadSidebarUsageInput } from './ThreadUsageSection';
import { tagSwatchColor } from './threadMenu/ThreadTagDots';
import { useBackLayer } from '../app/useBackLayer';
import { useDismissableLayer } from './useDismissableLayer';
import { useSidePanelFocus } from './useSidePanelFocus';
import { WorkspaceEntrances } from './workspace/WorkspaceEntrances';

export interface ThreadRightSidebarController {
  open: boolean;
  setOpen: (next: boolean | ((prev: boolean) => boolean)) => void;
  width: number;
  resizing: boolean;
  startResize: (e: ReactPointerEvent<HTMLDivElement>, maxWidth?: number) => void;
  resetWidth: () => void;
  handleResizerKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>, maxWidth?: number) => void;
  shortcutLabel?: string;
}

export interface ThreadRightSidebarProps {
  id: string;
  isMobile: boolean;
  open: boolean;
  width: number;
  resizing: boolean;
  maxWidth?: number;
  thread: UnifiedThread;
  executorPresence: string;
  modelLabel: string | null;
  permissionLabel: string | null;
  prEntries: readonly ThreadPrEntry[];
  usage?: ThreadSidebarUsageInput;
  files: readonly ThreadSidebarFile[];
  omittedFileCount?: number;
  mediaContext: DesktopMediaContext;
  onOpenFile: (target: FilePreviewTarget) => void;
  onOpenFeatureTab?: (tab: ThreadFeatureTab) => void;
  onClose: () => void;
  onStartResize: (e: ReactPointerEvent<HTMLDivElement>, maxWidth?: number) => void;
  onResetWidth: () => void;
  onResizerKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>, maxWidth?: number) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}

function statusBadgeLetter(status: TurnChangeKind): string {
  switch (status) {
    case 'added':
    case 'untracked':
      return 'A';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'copied':
      return 'C';
    default:
      return 'M';
  }
}

function statusBadgeTone(status: TurnChangeKind): string {
  if (status === 'added' || status === 'untracked') return 'is-added';
  if (status === 'deleted') return 'is-deleted';
  return 'is-modified';
}

function CopyPathButton({ value }: { value: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const handleCopy = () => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopied(true);
        window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => undefined);
  };

  return (
    <button
      type="button"
      className="nara-icon-btn nara-rside-copy-btn"
      onClick={handleCopy}
      title={copied ? t('thread.sidebar.copied') : t('thread.sidebar.copyPath')}
      aria-label={copied ? t('thread.sidebar.copied') : t('thread.sidebar.copyPath')}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
    </button>
  );
}

const ThreadFilesSection = memo(function ThreadFilesSection({
  files,
  omittedFileCount,
  mediaContext,
  isMobile,
  collapsed,
  onToggle,
  onOpenFile,
  onClose,
}: {
  files: readonly ThreadSidebarFile[];
  omittedFileCount: number;
  mediaContext: DesktopMediaContext;
  isMobile: boolean;
  collapsed: boolean;
  onToggle: () => void;
  onOpenFile: (target: FilePreviewTarget) => void;
  onClose: () => void;
}) {
  const { t, tp } = useI18n();
  if (files.length === 0 && omittedFileCount <= 0) return null;

  return (
    <SidebarSection
      title={t('thread.sidebar.sectionFiles')}
      ariaLabel={t('thread.sidebar.sectionFiles')}
      collapsed={collapsed}
      onToggle={onToggle}
      headerSummary={
        <span className="nara-rside-section-count">
          {omittedFileCount > 0 ? `${files.length}+` : files.length}
        </span>
      }
    >
      {files.length > 0 && (
        <ul className="nara-rside-files">
          {files.map((file) => {
            const isDeleted = file.status === 'deleted';
            const target = !isDeleted ? resolveFilePreviewTarget(file.openPath, mediaContext) : null;
            const leading =
              file.source === 'git' ? (
                <span className={`nara-turnchanges-status ${statusBadgeTone(file.status)}`}>
                  {statusBadgeLetter(file.status)}
                </span>
              ) : (
                <span className="nara-rside-file-glyph" aria-hidden="true">
                  <FileGlyph fileName={file.fileName} size={13} />
                </span>
              );
            const trailing =
              file.source === 'git' && (file.additions > 0 || file.deletions > 0) ? (
                <span className="nara-turnchanges-stats">
                  {file.additions > 0 && (
                    <span className="nara-turnchanges-add">+{file.additions}</span>
                  )}
                  {file.deletions > 0 && (
                    <span className="nara-turnchanges-del">-{file.deletions}</span>
                  )}
                </span>
              ) : file.source === 'generated' && file.ext ? (
                <span className="nara-rside-file-ext">{file.ext}</span>
              ) : null;
            const body = (
              <>
                {leading}
                <span className="nara-rside-file-main">
                  <span className={`nara-rside-file-name${isDeleted ? ' is-deleted' : ''}`}>
                    {file.fileName}
                  </span>
                  {file.dirPath && <span className="nara-rside-file-dir">{file.dirPath}</span>}
                </span>
                {trailing}
              </>
            );
            return (
              <li key={file.key}>
                {target ? (
                  <button
                    type="button"
                    className="nara-rside-file-row is-clickable"
                    title={file.displayPath}
                    onClick={() => {
                      onOpenFile(target);
                      if (isMobile) onClose();
                    }}
                  >
                    {body}
                  </button>
                ) : (
                  <div className="nara-rside-file-row is-static" title={file.displayPath}>
                    {body}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {omittedFileCount > 0 && (
        <div className="nara-rside-files-note">
          {tp(omittedFileCount, 'turnChanges.moreFilesOne', 'turnChanges.moreFiles')}
        </div>
      )}
    </SidebarSection>
  );
});

function ThreadSessionInfoSection({
  thread,
  executorPresence,
  modelLabel,
  permissionLabel,
  collapsed,
  onToggle,
}: {
  thread: UnifiedThread;
  executorPresence: string;
  modelLabel: string | null;
  permissionLabel: string | null;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const workingDir = thread.workingDir?.trim() || null;
  const projectDir = thread.projectDir?.trim() || null;
  const showProjectDir = Boolean(projectDir && projectDir !== workingDir);
  const tags = thread.tags ?? [];
  const hasAny = Boolean(
    workingDir ||
      showProjectDir ||
      thread.executorName ||
      modelLabel ||
      permissionLabel ||
      tags.length > 0,
  );
  if (!hasAny) return null;

  const dotClass = thread.executorOnline
    ? 'online'
    : executorPresence === 'checking'
      ? 'warn'
      : '';
  const collapsedSummary = collapsed
    ? (modelLabel ?? thread.executorName ?? null)
    : null;

  return (
    <SidebarSection
      title={t('thread.sidebar.sectionInfo')}
      ariaLabel={t('thread.sidebar.sectionInfo')}
      collapsed={collapsed}
      onToggle={onToggle}
      headerSummary={
        collapsedSummary ? (
          <span className="nara-rside-info-summary" title={collapsedSummary}>
            {collapsedSummary}
          </span>
        ) : undefined
      }
    >
      <dl className="nara-rside-meta">
        {workingDir && (
          <div className="nara-rside-meta-row is-path">
            <dt className="nara-rside-meta-label">{t('thread.sidebar.directory')}</dt>
            <dd className="nara-rside-meta-value-wrap">
              <span className="nara-rside-meta-path" title={workingDir}>
                {workingDir}
              </span>
              <CopyPathButton value={workingDir} />
            </dd>
          </div>
        )}
        {showProjectDir && projectDir && (
          <div className="nara-rside-meta-row is-path">
            <dt className="nara-rside-meta-label">{t('thread.sidebar.project')}</dt>
            <dd className="nara-rside-meta-value-wrap">
              <span className="nara-rside-meta-path" title={projectDir}>
                {projectDir}
              </span>
              <CopyPathButton value={projectDir} />
            </dd>
          </div>
        )}
        {thread.executorName && (
          <div className="nara-rside-meta-row">
            <dt className="nara-rside-meta-label">{t('thread.sidebar.device')}</dt>
            <dd className="nara-rside-meta-value">
              <span className={`nara-dot ${dotClass}`.trim()} aria-hidden="true" />
              <span className="nara-rside-meta-text">{thread.executorName}</span>
            </dd>
          </div>
        )}
        {modelLabel && (
          <div className="nara-rside-meta-row">
            <dt className="nara-rside-meta-label">{t('thread.sidebar.model')}</dt>
            <dd className="nara-rside-meta-value">
              <span className="nara-rside-meta-text" title={modelLabel}>
                {modelLabel}
              </span>
            </dd>
          </div>
        )}
        {permissionLabel && (
          <div className="nara-rside-meta-row">
            <dt className="nara-rside-meta-label">{t('thread.sidebar.permissions')}</dt>
            <dd className="nara-rside-meta-value">
              <span className="nara-rside-meta-text">{permissionLabel}</span>
            </dd>
          </div>
        )}
        {tags.length > 0 && (
          <div className="nara-rside-meta-row is-tags">
            <dt className="nara-rside-meta-label">{t('tags.title')}</dt>
            <dd className="nara-rside-tags">
              {tags.map((tag) => (
                <span key={tag.id} className="nara-rside-tag">
                  <span
                    className={`nara-rside-tag-dot${tag.color === 'white' || tag.color === 'none' ? ' is-white' : ''}`}
                    style={{ backgroundColor: tagSwatchColor(tag.color) }}
                    aria-hidden="true"
                  />
                  <span>{resolveTagDisplayName(tag, t)}</span>
                </span>
              ))}
            </dd>
          </div>
        )}
      </dl>
    </SidebarSection>
  );
}

function SidebarBody({
  thread,
  executorPresence,
  modelLabel,
  permissionLabel,
  prEntries,
  usage,
  files,
  omittedFileCount,
  mediaContext,
  isMobile,
  collapsedSections,
  onToggleSection,
  onOpenFile,
  open,
  onOpenFeatureTab,
  onClose,
  onModalOpenChange,
}: {
  thread: UnifiedThread;
  executorPresence: string;
  modelLabel: string | null;
  permissionLabel: string | null;
  prEntries: readonly ThreadPrEntry[];
  usage?: ThreadSidebarUsageInput;
  files: readonly ThreadSidebarFile[];
  omittedFileCount: number;
  mediaContext: DesktopMediaContext;
  isMobile: boolean;
  collapsedSections: ReadonlySet<RightSidebarSectionId>;
  onToggleSection: (id: RightSidebarSectionId) => void;
  onOpenFile: (target: FilePreviewTarget) => void;
  open: boolean;
  onOpenFeatureTab?: (tab: ThreadFeatureTab) => void;
  onClose: () => void;
  onModalOpenChange: (open: boolean) => void;
}) {
  return (
    <div className="nara-right-sidebar-scroll">
      {onOpenFeatureTab && (
        <WorkspaceEntrances
          thread={thread}
          open={open}
          onOpen={(tab) => {
            onOpenFeatureTab(tab);
            if (isMobile) onClose();
          }}
        />
      )}
      <ThreadPrSection
        threadId={thread.id}
        entries={prEntries}
        collapsed={collapsedSections.has('prs')}
        onToggle={() => onToggleSection('prs')}
      />
      {usage && (
        <ThreadUsageSection
          usage={usage}
          collapsed={collapsedSections.has('usage')}
          onToggle={() => onToggleSection('usage')}
          isMobile={isMobile}
          onClose={onClose}
          onModalOpenChange={onModalOpenChange}
        />
      )}
      <ThreadFilesSection
        files={files}
        omittedFileCount={omittedFileCount}
        mediaContext={mediaContext}
        isMobile={isMobile}
        collapsed={collapsedSections.has('files')}
        onToggle={() => onToggleSection('files')}
        onOpenFile={onOpenFile}
        onClose={onClose}
      />
      <ThreadSessionInfoSection
        thread={thread}
        executorPresence={executorPresence}
        modelLabel={modelLabel}
        permissionLabel={permissionLabel}
        collapsed={collapsedSections.has('details')}
        onToggle={() => onToggleSection('details')}
      />
    </div>
  );
}

export function ThreadRightSidebar({
  id,
  isMobile,
  open,
  width,
  resizing,
  maxWidth,
  thread,
  executorPresence,
  modelLabel,
  permissionLabel,
  prEntries,
  usage,
  files,
  omittedFileCount = 0,
  mediaContext,
  onOpenFile,
  onOpenFeatureTab,
  onClose,
  onStartResize,
  onResetWidth,
  onResizerKeyDown,
  triggerRef,
}: ThreadRightSidebarProps) {
  const { t } = useI18n();
  const drawerRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<RightSidebarSectionId>>(
    () => readCollapsedSidebarSections(),
  );
  const [modalOpen, setModalOpen] = useState(false);

  useEffect(() => {
    if (!open || !isMobile) setModalOpen(false);
  }, [open, isMobile]);

  const handleToggleSection = useCallback((sectionId: RightSidebarSectionId) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      if (!next.delete(sectionId)) next.add(sectionId);
      writeCollapsedSidebarSections(next);
      return next;
    });
  }, []);

  useDismissableLayer({
    enabled: isMobile && open && !modalOpen,
    refs: [drawerRef],
    onDismiss: onClose,
    closeOnBack: false,
  });
  useBackLayer(isMobile && open, onClose);

  useEffect(() => {
    const prev = wasOpenRef.current;
    wasOpenRef.current = isMobile && open;
    if (!isMobile) return;
    if (open && !prev) {
      drawerRef.current?.focus({ preventScroll: true });
    } else if (!open && prev) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [isMobile, open, triggerRef]);

  useSidePanelFocus(panelRef, !isMobile && open, triggerRef);

  if (isMobile) {
    if (typeof document === 'undefined') return null;
    return createPortal(
      <>
        <div
          className={`nara-mobile-scrim${open ? ' is-open' : ''}`}
          aria-hidden="true"
          onClick={() => {
            if (!modalOpen) onClose();
          }}
        />
        <aside
          ref={drawerRef}
          id={id}
          className={`nara-right-mobile-drawer${open ? ' is-open' : ''}`}
          role="dialog"
          aria-modal={open || undefined}
          aria-hidden={!open || undefined}
          aria-label={t('thread.sidebar.label')}
          tabIndex={-1}
          inert={!open || undefined}
        >
          <div className="nara-right-mobile-drawer-head">
            <span className="nara-right-mobile-drawer-title">{t('thread.sidebar.label')}</span>
            <button
              type="button"
              className="nara-icon-btn nara-mobile-drawer-close"
              onClick={onClose}
              title={t('thread.sidebar.close')}
              aria-label={t('thread.sidebar.close')}
            >
              <X size={16} />
            </button>
          </div>
          {open && (
            <SidebarBody
              thread={thread}
              executorPresence={executorPresence}
              modelLabel={modelLabel}
              permissionLabel={permissionLabel}
              prEntries={prEntries}
              usage={usage}
              files={files}
              omittedFileCount={omittedFileCount}
              mediaContext={mediaContext}
              isMobile={true}
              collapsedSections={collapsedSections}
              onToggleSection={handleToggleSection}
              onOpenFile={onOpenFile}
              open={open}
              onOpenFeatureTab={onOpenFeatureTab}
              onClose={onClose}
              onModalOpenChange={setModalOpen}
            />
          )}
        </aside>
      </>,
      document.body,
    );
  }

  if (!open) return null;

  const effectiveMax = maxWidth
    ? Math.max(RIGHT_SIDEBAR_MIN_WIDTH, Math.min(RIGHT_SIDEBAR_MAX_WIDTH, maxWidth))
    : RIGHT_SIDEBAR_MAX_WIDTH;

  return (
    <aside
      ref={panelRef}
      id={id}
      tabIndex={-1}
      className="nara-right-sidebar"
      aria-label={t('thread.sidebar.label')}
      style={{ '--nara-right-sidebar-width': `${width}px` } as CSSProperties}
    >
      <div
        className={`nara-right-sidebar-resizer${resizing ? ' is-active' : ''}`}
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-valuenow={Math.min(width, effectiveMax)}
        aria-valuemin={RIGHT_SIDEBAR_MIN_WIDTH}
        aria-valuemax={effectiveMax}
        aria-label={t('thread.sidebar.resize')}
        onPointerDown={(e) => onStartResize(e, maxWidth)}
        onDoubleClick={onResetWidth}
        onKeyDown={(e) => onResizerKeyDown(e, maxWidth)}
      />
      <SidebarBody
        thread={thread}
        executorPresence={executorPresence}
        modelLabel={modelLabel}
        permissionLabel={permissionLabel}
        prEntries={prEntries}
        usage={usage}
        files={files}
        omittedFileCount={omittedFileCount}
        mediaContext={mediaContext}
        isMobile={false}
        collapsedSections={collapsedSections}
        onToggleSection={handleToggleSection}
        onOpenFile={onOpenFile}
        open={open}
        onOpenFeatureTab={onOpenFeatureTab}
        onClose={onClose}
        onModalOpenChange={setModalOpen}
      />
    </aside>
  );
}
