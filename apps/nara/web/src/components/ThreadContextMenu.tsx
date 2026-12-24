import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  CalendarClock,
  CheckCheck,
  ChevronRight,
  CircleDot,
  Clock,
  ExternalLink,
  FolderInput,
  Link2,
  ListChecks,
  Pencil,
  Pin,
  PinOff,
  Split,
  Trash2,
  Users,
} from 'lucide-react';
import type { TaskTag } from '@cindy/maker-shared';
import { taskSnoozeOptions } from '@cindy/maker-shared/task-snooze-options';
import type { SharedTaskHostState } from '@cindy/device-link';
import { useI18n } from '../i18n';
import { hasRunningTurn } from '../pluginPageActivity';
import { resolveThreadMenuCapabilities, type Point } from '../threadContextMenuModel';
import type { UnifiedThread, WorktreeRemovalPreflight } from '../types';
import {
  MoveProjectSubmenu,
  ShareSubmenu,
  SnoozeSubmenu,
  type OpenSubmenu,
} from './threadMenu/ThreadMenuSubmenus';
import { ThreadTagStrip } from './threadMenu/ThreadTagStrip';
import { useThreadMenuData } from './threadMenu/useThreadMenuData';
import { useThreadMenuLayer } from './threadMenu/useThreadMenuLayer';

export {
  getCachedTagCatalog,
  getTagCatalogGeneration,
  syncTagCatalogAuthScope,
  updateCachedTagCatalog,
} from './threadMenu/tagCatalogCache';
export { ThreadTagDots, threadTitleTagColor } from './threadMenu/ThreadTagDots';
export { InlineThreadRename } from './threadMenu/InlineThreadRename';

export interface ThreadContextMenuProps {
  thread: UnifiedThread;
  authScopeKey: string;
  position: Point;
  isMainBuddyThread?: boolean;
  onClose: () => void;
  onMarkRead?: (thread: UnifiedThread) => void;
  onMarkUnread?: (thread: UnifiedThread) => void;
  onTogglePin: (thread: UnifiedThread) => void;
  onSnooze: (thread: UnifiedThread, untilIso: string | null) => void;
  onOpenCustomSnooze: (thread: UnifiedThread) => void;
  onStartRename: (thread: UnifiedThread) => void;
  onFork?: (thread: UnifiedThread) => void;
  onAutomate?: (thread: UnifiedThread) => void;
  onTagsChanged: (thread: UnifiedThread, nextTags: TaskTag[], catalog: TaskTag[]) => void;
  onOpenTagManager: (thread: UnifiedThread) => void;
  onCopyLink: (thread: UnifiedThread) => void;
  onOpenInNewTab: (thread: UnifiedThread) => void;
  onSelect?: (thread: UnifiedThread) => void;
  onOpenShareModal: (thread: UnifiedThread, state: SharedTaskHostState | null) => void;
  onCopyShareInvite: (thread: UnifiedThread, sharedTaskId: string, title: string) => void;
  onRequestStopSharing: (thread: UnifiedThread, state: SharedTaskHostState | null) => void;
  onMoveToProject: (thread: UnifiedThread, workingDir: string | null, projectName?: string) => void;
  onArchiveToggle: (
    thread: UnifiedThread,
    preflightHint?: WorktreeRemovalPreflight | null,
  ) => void;
  onRequestDelete: (
    thread: UnifiedThread,
    preflightHint?: WorktreeRemovalPreflight | null,
  ) => void;
  onError?: (message: string) => void;
}

function MenuActionItem({
  icon,
  label,
  danger,
  disabled,
  title,
  onMouseEnter,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  onMouseEnter: () => void;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={danger ? 'nara-ctx-item danger' : 'nara-ctx-item'}
      disabled={disabled}
      title={title}
      onMouseEnter={onMouseEnter}
      onClick={onClick}
    >
      <span className="nara-ctx-icon">{icon}</span>
      <span className="nara-ctx-label">{label}</span>
    </button>
  );
}

function SubmenuTriggerItem({
  triggerRef,
  submenu,
  openSubmenu,
  disabled,
  icon,
  label,
  onActivate,
  onScheduleClose,
}: {
  triggerRef: RefObject<HTMLButtonElement | null>;
  submenu: Exclude<OpenSubmenu, null>;
  openSubmenu: OpenSubmenu;
  disabled: boolean;
  icon: ReactNode;
  label: string;
  onActivate: (sub: OpenSubmenu, focusFirst?: boolean) => void;
  onScheduleClose: () => void;
}) {
  const expanded = openSubmenu === submenu;
  return (
    <button
      ref={triggerRef}
      type="button"
      role="menuitem"
      aria-haspopup="menu"
      aria-expanded={expanded}
      className={`nara-ctx-item ${expanded ? 'highlighted' : ''}`}
      disabled={disabled}
      onMouseEnter={() => onActivate(submenu)}
      onMouseLeave={() => onScheduleClose()}
      onClick={() => onActivate(expanded ? null : submenu, true)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onActivate(submenu, true);
        }
      }}
    >
      <span className="nara-ctx-icon">{icon}</span>
      <span className="nara-ctx-label">{label}</span>
      <ChevronRight size={13} className="nara-ctx-chevron" />
    </button>
  );
}

export function ThreadContextMenu({
  thread,
  authScopeKey,
  position,
  isMainBuddyThread = false,
  onClose,
  onMarkRead,
  onMarkUnread,
  onTogglePin,
  onSnooze,
  onOpenCustomSnooze,
  onStartRename,
  onFork,
  onAutomate,
  onTagsChanged,
  onOpenTagManager,
  onCopyLink,
  onOpenInNewTab,
  onSelect,
  onOpenShareModal,
  onCopyShareInvite,
  onRequestStopSharing,
  onMoveToProject,
  onArchiveToggle,
  onRequestDelete,
  onError,
}: ThreadContextMenuProps) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const snoozeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const shareTriggerRef = useRef<HTMLButtonElement | null>(null);
  const moveTriggerRef = useRef<HTMLButtonElement | null>(null);
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  const didInitialFocusRef = useRef(false);
  const focusSubmenuPendingRef = useRef(false);

  const [menuNow] = useState(() => new Date());
  const [coords, setCoords] = useState<Point>(position);
  const [positioned, setPositioned] = useState(false);
  const [openSubmenu, setOpenSubmenu] = useState<OpenSubmenu>(null);
  const [submenuCoords, setSubmenuCoords] = useState<Point | null>(null);

  const caps = useMemo(
    () =>
      resolveThreadMenuCapabilities(thread, {
        isMainBuddyThread,
        nowMs: menuNow.getTime(),
      }),
    [thread, isMainBuddyThread, menuNow],
  );

  const snoozePresets = useMemo(() => taskSnoozeOptions(menuNow), [menuNow]);

  useEffect(() => {
    previouslyFocusedRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const restoreTarget = previouslyFocusedRef.current;
      const active = document.activeElement;
      const menuEl = menuRef.current;
      const subEl = submenuRef.current;
      const focusWasInMenu =
        !active ||
        active === document.body ||
        Boolean(menuEl?.contains(active)) ||
        Boolean(subEl?.contains(active));
      if (focusWasInMenu && restoreTarget?.isConnected) {
        queueMicrotask(() => {
          const current = document.activeElement;
          if (restoreTarget.isConnected && (!current || current === document.body)) {
            restoreTarget.focus();
          }
        });
      }
    };
  }, []);

  const data = useThreadMenuData({
    thread,
    authScopeKey,
    isMainBuddyThread,
    caps,
    openSubmenu,
    onTargetSwitch: () => {
      didInitialFocusRef.current = false;
      focusSubmenuPendingRef.current = false;
      setOpenSubmenu(null);
      setSubmenuCoords(null);
    },
    onTagsChanged,
    onError,
    t,
  });

  const {
    cancelPendingSubmenuClose,
    scheduleSubmenuClose,
    activateSubmenu,
    handleMenuKeyDown,
  } = useThreadMenuLayer({
    threadId: thread.id,
    position,
    tagsLength: data.tags.length,
    tagsUnavailable: data.tagsUnavailable,
    sharingState: data.sharingState,
    projects: data.projects,
    projectsLoading: data.projectsLoading,
    projectsError: data.projectsError,
    menuRef,
    submenuRef,
    snoozeTriggerRef,
    shareTriggerRef,
    moveTriggerRef,
    didInitialFocusRef,
    focusSubmenuPendingRef,
    coords,
    setCoords,
    positioned,
    setPositioned,
    openSubmenu,
    setOpenSubmenu,
    submenuCoords,
    setSubmenuCoords,
    onClose,
  });

  const activeShareDetail =
    data.sharingState?.detail?.status === 'active' ? data.sharingState.detail : null;
  const shareExplicitlyUnavailable = data.sharingState !== null && !data.sharingState.available;

  const showMarkUnread = !onMarkRead && caps.canMarkUnread && Boolean(onMarkUnread);
  const showForkRow = caps.canFork && Boolean(onFork);
  const showTopGroup =
    Boolean(onMarkRead) || showMarkUnread || caps.canPin || caps.canSnooze || caps.canRename || showForkRow;
  const showTagStrip = caps.canTag && !data.tagsUnavailable && !caps.writesBlocked;
  const showShareRow = caps.canShare && !shareExplicitlyUnavailable;
  const showMoveRow = caps.canMoveProject;
  const showLifecycleGroup = caps.canArchive || caps.canUnarchive || caps.canDelete;

  const submenuSharedProps = {
    submenuRef,
    anchorCoords: coords,
    submenuCoords,
    onCancelClose: cancelPendingSubmenuClose,
    onScheduleClose: scheduleSubmenuClose,
    onKeyDown: handleMenuKeyDown,
  };

  const content = (
    <>
      <div
        ref={menuRef}
        role="menu"
        tabIndex={-1}
        aria-label={t('threadMenu.ariaLabel')}
        className="nara-ctx-menu"
        style={{
          left: coords.x,
          top: coords.y,
          visibility: positioned ? 'visible' : 'hidden',
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onKeyDown={handleMenuKeyDown}
      >
        {showTopGroup && (
          <>
            {onMarkRead && (
              <MenuActionItem
                icon={<CheckCheck size={14} />}
                label={t('threadMenu.markRead')}
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onMarkRead(thread);
                }}
              />
            )}

            {showMarkUnread && onMarkUnread && (
              <MenuActionItem
                icon={<CircleDot size={14} />}
                label={t('threadMenu.markUnread')}
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onMarkUnread(thread);
                }}
              />
            )}

            {caps.canPin && (
              <MenuActionItem
                icon={thread.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                label={thread.pinned ? t('threadMenu.unpin') : t('threadMenu.pin')}
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onTogglePin(thread);
                }}
              />
            )}

            {caps.canSnooze && (
              <SubmenuTriggerItem
                triggerRef={snoozeTriggerRef}
                submenu="snooze"
                openSubmenu={openSubmenu}
                disabled={caps.writesBlocked}
                icon={<Clock size={14} />}
                label={t('threadMenu.snooze.title')}
                onActivate={activateSubmenu}
                onScheduleClose={scheduleSubmenuClose}
              />
            )}

            {caps.canRename && (
              <MenuActionItem
                icon={<Pencil size={14} />}
                label={t('threadMenu.rename.action')}
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onStartRename(thread);
                }}
              />
            )}

            {showForkRow && onFork && (
              <MenuActionItem
                icon={<Split size={14} />}
                label={t('threadMenu.fork')}
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onFork(thread);
                }}
              />
            )}

            {onAutomate && caps.canAutomate && (
              <MenuActionItem
                icon={<CalendarClock size={14} />}
                label={t('automationEditor.automate')}
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onAutomate(thread);
                }}
              />
            )}
          </>
        )}

        {showTagStrip && (
          <>
            {showTopGroup && <div className="nara-ctx-divider" />}
            <ThreadTagStrip
              thread={thread}
              tags={data.tags}
              selectedTags={data.selectedTags}
              tagsBusy={data.tagsBusy}
              hoveredTagId={data.hoveredTagId}
              onHoveredTagIdChange={data.setHoveredTagId}
              onScheduleSubmenuClose={scheduleSubmenuClose}
              onToggleTag={(tag) => void data.toggleTagQuick(tag)}
              onClose={onClose}
              onOpenTagManager={onOpenTagManager}
            />
          </>
        )}

        {(showTopGroup || showTagStrip) && <div className="nara-ctx-divider" />}

        <MenuActionItem
          icon={<Link2 size={14} />}
          label={t('threadMenu.copyLink')}
          onMouseEnter={() => scheduleSubmenuClose()}
          onClick={() => {
            onClose();
            onCopyLink(thread);
          }}
        />

        <MenuActionItem
          icon={<ExternalLink size={14} />}
          label={t('threadMenu.openInNewTab')}
          onMouseEnter={() => scheduleSubmenuClose()}
          onClick={() => {
            onClose();
            onOpenInNewTab(thread);
          }}
        />

        {onSelect && (
          <MenuActionItem
            icon={<ListChecks size={14} />}
            label={t('taskBulk.selectOne')}
            onMouseEnter={() => scheduleSubmenuClose()}
            onClick={() => {
              onClose();
              onSelect(thread);
            }}
          />
        )}

        {(showShareRow || showMoveRow) && (
          <>
            <div className="nara-ctx-divider" />
            {showShareRow &&
              (activeShareDetail ? (
                <SubmenuTriggerItem
                  triggerRef={shareTriggerRef}
                  submenu="share"
                  openSubmenu={openSubmenu}
                  disabled={caps.writesBlocked}
                  icon={<Users size={14} />}
                  label={t('threadMenu.share.manage')}
                  onActivate={activateSubmenu}
                  onScheduleClose={scheduleSubmenuClose}
                />
              ) : (
                <MenuActionItem
                  icon={<Users size={14} />}
                  label={t('threadMenu.share.action')}
                  disabled={caps.writesBlocked}
                  onMouseEnter={() => scheduleSubmenuClose()}
                  onClick={() => {
                    onClose();
                    onOpenShareModal(thread, data.sharingState);
                  }}
                />
              ))}

            {showMoveRow && (
              <SubmenuTriggerItem
                triggerRef={moveTriggerRef}
                submenu="move"
                openSubmenu={openSubmenu}
                disabled={caps.writesBlocked}
                icon={<FolderInput size={14} />}
                label={t('threadMenu.move.action')}
                onActivate={activateSubmenu}
                onScheduleClose={scheduleSubmenuClose}
              />
            )}
          </>
        )}

        {showLifecycleGroup && (
          <>
            <div className="nara-ctx-divider" />
            {caps.canUnarchive && (
              <MenuActionItem
                icon={<ArchiveRestore size={14} />}
                label={t('threadMenu.unarchive')}
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onArchiveToggle(thread, data.preflightRef.current);
                }}
              />
            )}
            {caps.canArchive && (
              <MenuActionItem
                icon={<Archive size={14} />}
                label={t('threadMenu.archive')}
                disabled={
                  caps.writesBlocked ||
                  hasRunningTurn(thread) ||
                  (thread.executorOnline && thread.autoContinuePending === true) ||
                  Boolean(thread.orcaWorkers?.some((w) => w.running))
                }
                title={
                  hasRunningTurn(thread) ||
                  (thread.executorOnline && thread.autoContinuePending === true) ||
                  Boolean(thread.orcaWorkers?.some((w) => w.running))
                    ? t('threadMenu.archiveRunningBlocked')
                    : undefined
                }
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onArchiveToggle(thread, data.preflightRef.current);
                }}
              />
            )}
            {caps.canDelete && (
              <MenuActionItem
                icon={<Trash2 size={14} />}
                label={t('threadMenu.delete')}
                danger
                disabled={caps.writesBlocked}
                onMouseEnter={() => scheduleSubmenuClose()}
                onClick={() => {
                  onClose();
                  onRequestDelete(thread, data.preflightRef.current);
                }}
              />
            )}
          </>
        )}
      </div>

      {openSubmenu === 'snooze' && (
        <SnoozeSubmenu
          {...submenuSharedProps}
          thread={thread}
          isSnoozed={caps.isSnoozed}
          menuNow={menuNow}
          snoozePresets={snoozePresets}
          onClose={onClose}
          onSnooze={onSnooze}
          onOpenCustomSnooze={onOpenCustomSnooze}
        />
      )}

      {openSubmenu === 'share' && activeShareDetail && (
        <ShareSubmenu
          {...submenuSharedProps}
          thread={thread}
          sharingState={data.sharingState}
          activeShareDetail={activeShareDetail}
          onClose={onClose}
          onCopyShareInvite={onCopyShareInvite}
          onOpenShareModal={onOpenShareModal}
          onRequestStopSharing={onRequestStopSharing}
        />
      )}

      {openSubmenu === 'move' && (
        <MoveProjectSubmenu
          {...submenuSharedProps}
          thread={thread}
          projects={data.projects}
          projectsLoading={data.projectsLoading}
          projectsError={data.projectsError}
          onRetryProjects={data.retryProjects}
          onClose={onClose}
          onMoveToProject={onMoveToProject}
        />
      )}
    </>
  );

  return createPortal(content, document.body);
}
