import type {
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  RefObject,
} from 'react';
import { Bell, Check, Copy, FolderClosed, MessageCircle, Users, X } from 'lucide-react';
import type { SharedTaskHostState } from '@cindy/device-link';
import { INDEFINITE_SNOOZE_UNTIL } from '@cindy/maker-shared/live-task-priority';
import {
  formatTaskSnoozeTime,
  type TaskSnoozeOption,
} from '@cindy/maker-shared/task-snooze-options';
import { useI18n, type MessageKey } from '../../i18n';
import { normalizeProjectComparePath, type Point } from '../../threadContextMenuModel';
import type { RunnerProjectOption, UnifiedThread } from '../../types';
import { Spinner } from '../Spinner';

export type OpenSubmenu = 'snooze' | 'move' | 'share' | null;

const SNOOZE_OPTION_LABEL_KEYS: Record<TaskSnoozeOption['id'], MessageKey> = {
  oneHour: 'threadMenu.snooze.oneHour',
  threeHours: 'threadMenu.snooze.threeHours',
  thisEvening: 'threadMenu.snooze.thisEvening',
  tomorrow: 'threadMenu.snooze.tomorrow',
  nextWeek: 'threadMenu.snooze.nextWeek',
};

interface SubmenuSharedProps {
  submenuRef: RefObject<HTMLDivElement | null>;
  anchorCoords: Point;
  submenuCoords: Point | null;
  onCancelClose: () => void;
  onScheduleClose: () => void;
  onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
}

function SubmenuSurface({
  submenuRef,
  ariaLabel,
  extraClassName,
  anchorCoords,
  submenuCoords,
  onCancelClose,
  onScheduleClose,
  onKeyDown,
  children,
}: SubmenuSharedProps & {
  ariaLabel: string;
  extraClassName?: string;
  children: ReactNode;
}) {
  return (
    <div
      ref={submenuRef}
      role="menu"
      tabIndex={-1}
      aria-label={ariaLabel}
      className={
        extraClassName
          ? `nara-ctx-menu nara-ctx-submenu ${extraClassName}`
          : 'nara-ctx-menu nara-ctx-submenu'
      }
      style={{
        left: submenuCoords?.x ?? anchorCoords.x + 216,
        top: submenuCoords?.y ?? anchorCoords.y,
        visibility: submenuCoords ? 'visible' : 'hidden',
      }}
      onMouseEnter={() => onCancelClose()}
      onMouseLeave={() => onScheduleClose()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>
  );
}

export function SnoozeSubmenu({
  thread,
  isSnoozed,
  menuNow,
  snoozePresets,
  onClose,
  onSnooze,
  onOpenCustomSnooze,
  ...surfaceProps
}: SubmenuSharedProps & {
  thread: UnifiedThread;
  isSnoozed: boolean;
  menuNow: Date;
  snoozePresets: readonly TaskSnoozeOption[];
  onClose: () => void;
  onSnooze: (thread: UnifiedThread, untilIso: string | null) => void;
  onOpenCustomSnooze: (thread: UnifiedThread) => void;
}) {
  const { locale, t } = useI18n();
  return (
    <SubmenuSurface {...surfaceProps} ariaLabel={t('threadMenu.snooze.title')}>
      {isSnoozed && (
        <>
          <button
            type="button"
            role="menuitem"
            className="nara-ctx-item"
            onClick={() => {
              onClose();
              onSnooze(thread, null);
            }}
          >
            <span className="nara-ctx-icon">
              <Bell size={14} />
            </span>
            <span className="nara-ctx-label">{t('threadMenu.snooze.wake')}</span>
          </button>
          <div className="nara-ctx-divider" />
        </>
      )}
      {snoozePresets.map((opt) => (
        <button
          key={opt.id}
          type="button"
          role="menuitem"
          className="nara-ctx-item"
          onClick={() => {
            onClose();
            onSnooze(thread, opt.until.toISOString());
          }}
        >
          <span className="nara-ctx-label">{t(SNOOZE_OPTION_LABEL_KEYS[opt.id])}</span>
          <time dateTime={opt.until.toISOString()} className="nara-ctx-meta">
            {formatTaskSnoozeTime(opt, menuNow, locale)}
          </time>
        </button>
      ))}
      <button
        type="button"
        role="menuitem"
        className="nara-ctx-item"
        onClick={() => {
          onClose();
          onSnooze(thread, INDEFINITE_SNOOZE_UNTIL);
        }}
      >
        <span className="nara-ctx-label">{t('threadMenu.snooze.indefinite')}</span>
      </button>
      <div className="nara-ctx-divider" />
      <button
        type="button"
        role="menuitem"
        className="nara-ctx-item"
        onClick={() => {
          onClose();
          onOpenCustomSnooze(thread);
        }}
      >
        <span className="nara-ctx-label">{t('threadMenu.snooze.custom')}</span>
      </button>
    </SubmenuSurface>
  );
}

export function ShareSubmenu({
  thread,
  sharingState,
  activeShareDetail,
  onClose,
  onCopyShareInvite,
  onOpenShareModal,
  onRequestStopSharing,
  ...surfaceProps
}: SubmenuSharedProps & {
  thread: UnifiedThread;
  sharingState: SharedTaskHostState | null;
  activeShareDetail: NonNullable<SharedTaskHostState['detail']>;
  onClose: () => void;
  onCopyShareInvite: (thread: UnifiedThread, sharedTaskId: string, title: string) => void;
  onOpenShareModal: (thread: UnifiedThread, state: SharedTaskHostState | null) => void;
  onRequestStopSharing: (thread: UnifiedThread, state: SharedTaskHostState | null) => void;
}) {
  const { t } = useI18n();
  return (
    <SubmenuSurface {...surfaceProps} ariaLabel={t('threadMenu.share.manage')}>
      <button
        type="button"
        role="menuitem"
        className="nara-ctx-item"
        onClick={() => {
          onClose();
          onCopyShareInvite(thread, activeShareDetail.sharedTaskId, activeShareDetail.title);
        }}
      >
        <span className="nara-ctx-icon">
          <Copy size={14} />
        </span>
        <span className="nara-ctx-label">{t('threadMenu.share.copyInvite')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="nara-ctx-item"
        onClick={() => {
          onClose();
          onOpenShareModal(thread, sharingState);
        }}
      >
        <span className="nara-ctx-icon">
          <Users size={14} />
        </span>
        <span className="nara-ctx-label">{t('threadMenu.share.manageMembers')}</span>
      </button>
      <div className="nara-ctx-divider" />
      <button
        type="button"
        role="menuitem"
        className="nara-ctx-item danger"
        onClick={() => {
          onClose();
          onRequestStopSharing(thread, sharingState);
        }}
      >
        <span className="nara-ctx-icon">
          <X size={14} />
        </span>
        <span className="nara-ctx-label">{t('threadMenu.share.stopSharing')}</span>
      </button>
    </SubmenuSurface>
  );
}

export function MoveProjectSubmenu({
  thread,
  projects,
  projectsLoading,
  projectsError,
  onRetryProjects,
  onClose,
  onMoveToProject,
  ...surfaceProps
}: SubmenuSharedProps & {
  thread: UnifiedThread;
  projects: readonly RunnerProjectOption[] | null;
  projectsLoading: boolean;
  projectsError: boolean;
  onRetryProjects: () => void;
  onClose: () => void;
  onMoveToProject: (thread: UnifiedThread, workingDir: string | null, projectName?: string) => void;
}) {
  const { t } = useI18n();
  const currentProjectNorm = normalizeProjectComparePath(
    thread.workspaceKind === 'dialogue' ? null : (thread.projectDir ?? thread.workingDir),
  );
  const isDialogue = thread.workspaceKind === 'dialogue' || !currentProjectNorm;

  return (
    <SubmenuSurface
      {...surfaceProps}
      ariaLabel={t('threadMenu.move.action')}
      extraClassName="nara-ctx-submenu-projects"
    >
      <div className="nara-ctx-section-label">
        {t('threadMenu.move.projectsOn', { device: thread.executorName })}
      </div>
      {projectsLoading ? (
        <div className="nara-ctx-status-row">
          <Spinner size={13} />
          <span>{t('threadMenu.move.loading')}</span>
        </div>
      ) : projectsError ? (
        <button
          type="button"
          role="menuitem"
          className="nara-ctx-item"
          onClick={onRetryProjects}
        >
          <span className="nara-ctx-label">{t('newThread.retry')}</span>
        </button>
      ) : projects && projects.length > 0 ? (
        <div className="nara-ctx-scroll">
          {projects.map((proj) => {
            const isCurrent =
              !isDialogue && normalizeProjectComparePath(proj.path) === currentProjectNorm;
            return (
              <button
                key={proj.path}
                type="button"
                role="menuitem"
                disabled={isCurrent}
                className="nara-ctx-item nara-ctx-project-item"
                title={proj.path}
                onClick={() => {
                  onClose();
                  onMoveToProject(thread, proj.path, proj.name);
                }}
              >
                <span className="nara-ctx-icon">
                  {isCurrent ? <Check size={14} /> : <FolderClosed size={14} />}
                </span>
                <span className="nara-ctx-project-text">
                  <span className="nara-ctx-project-name">{proj.name}</span>
                  <span className="nara-ctx-project-path">{proj.path}</span>
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="nara-ctx-status-row">{t('threadMenu.move.empty')}</div>
      )}

      {!isDialogue && (
        <>
          <div className="nara-ctx-divider" />
          <button
            type="button"
            role="menuitem"
            className="nara-ctx-item"
            onClick={() => {
              onClose();
              onMoveToProject(thread, null);
            }}
          >
            <span className="nara-ctx-icon">
              <MessageCircle size={14} />
            </span>
            <span className="nara-ctx-label">{t('threadMenu.move.toChat')}</span>
          </button>
        </>
      )}
    </SubmenuSurface>
  );
}
