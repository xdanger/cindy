import { useMemo, type ReactNode } from 'react';
import { Archive, ArchiveRestore, MessageCircle, PanelLeftClose } from 'lucide-react';
import { formatThreadDisplayTitle, useI18n } from '../i18n';
import { isBuddyMainThread, sortBuddyThreads } from '../net/buddies';
import type { BuddyProfile, UnifiedThread } from '../types';
import { BuddyAvatar } from './BuddyAvatar';
import {
  MobileDrawerDock,
  MobileDrawerHeader,
  type MobileDrawerChromeProps,
} from './MobileDrawerChrome';
import { InlineThreadRename } from './ThreadContextMenu';
import { ThreadCrystal } from './ThreadCrystal';
import { resolveContextMenuAnchor, resolveThreadMenuCapabilities } from '../threadContextMenuModel';
import { handleThreadListKeyDown } from '../threadListNavigation';
import { resolveBuddyPresence, useExecutorPresence } from '../executorPresence';

export function BuddySidebar({
  buddy,
  threads,
  selectedThreadId,
  toggleSidebarShortcut,
  isMobile = false,
  mobileChrome,
  sidebarBottomSlot,
  onToggleSidebar,
  onSelectThread,
  contextMenuThreadId = null,
  renamingThreadId = null,
  onThreadContextMenu,
  onCommitRenameThread,
  onCancelRenameThread,
  onRenameError,
  onArchiveToggleThread,
}: {
  buddy: BuddyProfile;
  threads: UnifiedThread[];
  selectedThreadId: string | null;
  toggleSidebarShortcut: string;
  isMobile?: boolean;
  mobileChrome?: MobileDrawerChromeProps;
  sidebarBottomSlot?: ReactNode;
  onToggleSidebar: () => void;
  onSelectThread: (thread: UnifiedThread) => void;
  contextMenuThreadId?: string | null;
  renamingThreadId?: string | null;
  onThreadContextMenu?: (
    thread: UnifiedThread,
    position: { x: number; y: number },
    isMain: boolean,
  ) => void;
  onCommitRenameThread?: (thread: UnifiedThread, nextTitle: string) => void;
  onCancelRenameThread?: () => void;
  onRenameError?: (message: string) => void;
  onArchiveToggleThread?: (thread: UnifiedThread) => void;
}) {
  const { t } = useI18n();
  const resolvePresence = useExecutorPresence();
  const buddyPresence = resolveBuddyPresence(resolvePresence, buddy);
  const hideLabel = t('nav.hideSidebar', { shortcut: toggleSidebarShortcut });
  const orderedThreads = useMemo(
    () => sortBuddyThreads(threads, buddy.canonicalThreadId),
    [threads, buddy.canonicalThreadId],
  );

  return (
    <aside
      className={`nara-sidebar ${isMobile ? 'is-mobile' : ''}`}
      aria-label={t('buddy.ariaLabel', { name: buddy.name })}
    >
      {isMobile && mobileChrome ? (
        <MobileDrawerHeader {...mobileChrome} title={buddy.name} />
      ) : (
        <div className="nara-sidebar-top">
          <button
            type="button"
            className="nara-icon-btn"
            onClick={onToggleSidebar}
            title={hideLabel}
            aria-label={hideLabel}
          >
            <PanelLeftClose size={16} />
          </button>
          <div className="nara-buddy-top-meta">
            <span className={`nara-dot ${buddyPresence === 'online' ? 'online' : buddyPresence === 'checking' ? 'pulsing' : ''}`} />
            <span className="nara-buddy-top-device">{buddy.executorName}</span>
          </div>
        </div>
      )}

      <div className="nara-buddy-card">
        <BuddyAvatar buddy={buddy} size={36} />
        <div className="nara-buddy-card-info">
          <div className="nara-buddy-card-name">
            {isMobile ? (
              <span className="nara-buddy-top-meta">
                <span className={`nara-dot ${buddyPresence === 'online' ? 'online' : buddyPresence === 'checking' ? 'pulsing' : ''}`} />
                <span className="nara-buddy-top-device">{buddy.executorName}</span>
              </span>
            ) : (
              buddy.name
            )}
          </div>
          {buddy.description && <div className="nara-buddy-card-desc">{buddy.description}</div>}
        </div>
      </div>

      <div
        className="nara-thread-list"
        role="list"
        onContextMenu={(e) => {
          e.preventDefault();
        }}
        onKeyDown={(e) => {
          if (contextMenuThreadId) return;
          handleThreadListKeyDown(e);
        }}
      >
        {orderedThreads.length === 0 ? (
          <div className="nara-empty-muted">{t('buddy.empty', { name: buddy.name })}</div>
        ) : (
          orderedThreads.map((thread) => {
            const active = thread.id === selectedThreadId;
            const isPrimaryMain = thread.id === buddy.canonicalThreadId;
            const isMain = isBuddyMainThread(buddy, thread.id);
            const isRenaming = !isMain && renamingThreadId === thread.id;
            const isContextOpen = contextMenuThreadId === thread.id;
            const iconClass = [
              'nara-thread-icon-wrap',
              thread.running ? 'running' : '',
              thread.needsYou ? 'needs-you' : '',
              resolvePresence(thread.executorId, thread.executorOnline) === 'offline' ? 'offline' : '',
            ]
              .filter(Boolean)
              .join(' ');
            const displayTitle = isPrimaryMain
              ? t('buddy.mainChat', { name: buddy.name })
              : formatThreadDisplayTitle(thread.title, t);
            const caps = resolveThreadMenuCapabilities(thread, { isMainBuddyThread: isMain });
            const archiveAction =
              !isMobile && onArchiveToggleThread && !caps.writesBlocked
                ? caps.canUnarchive
                  ? 'unarchive'
                  : caps.canArchive
                    ? 'archive'
                    : null
                : null;
            const archiveBlocked = archiveAction === 'archive' && thread.running;
            const archiveLabel = archiveBlocked
              ? t('threadMenu.archiveRunningBlocked')
              : t(archiveAction === 'unarchive' ? 'threadMenu.unarchive' : 'threadMenu.archive');
            if (isRenaming) {
              return (
                <div
                  key={thread.id}
                  role="listitem"
                  className={`nara-thread-row editing ${active ? 'active' : ''}`}
                >
                  <div className={iconClass}>
                    <ThreadCrystal running={thread.running} />
                  </div>
                  <div className="nara-thread-body">
                    <InlineThreadRename
                      thread={thread}
                      initialTitle={thread.title}
                      onCommit={(nextTitle) => onCommitRenameThread?.(thread, nextTitle)}
                      onCancel={() => onCancelRenameThread?.()}
                      onError={onRenameError}
                    />
                  </div>
                </div>
              );
            }
            return (
              <div
                key={thread.id}
                role="listitem"
                className={`nara-thread-row-wrap ${archiveAction ? 'has-action' : ''}`}
                onContextMenu={(e) => {
                  if (!onThreadContextMenu) return;
                  e.preventDefault();
                  e.stopPropagation();
                  onThreadContextMenu(thread, resolveContextMenuAnchor(e), isMain);
                }}
              >
                <button
                  type="button"
                  className={`nara-thread-row ${active ? 'active' : ''} ${thread.needsYou ? 'needs-you' : ''} ${isContextOpen ? 'context-open' : ''}`}
                  onClick={() => onSelectThread(thread)}
                  title={displayTitle}
                >
                  <div className={iconClass}>
                    {isMain && !thread.running ? (
                      <MessageCircle size={13} strokeWidth={1.85} />
                    ) : (
                      <ThreadCrystal running={thread.running} />
                    )}
                  </div>
                  <div className="nara-thread-body">
                    <div className="nara-thread-title-row">
                      <div className="nara-thread-title">{displayTitle}</div>
                    </div>
                    {thread.preview && <div className="nara-thread-preview">{thread.preview}</div>}
                  </div>
                </button>
                {archiveAction && (
                  <button
                    type="button"
                    className="nara-thread-row-action"
                    disabled={archiveBlocked}
                    title={archiveLabel}
                    aria-label={archiveLabel}
                    onClick={() => {
                      onArchiveToggleThread?.(thread);
                    }}
                  >
                    {archiveAction === 'unarchive' ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      {sidebarBottomSlot}

      {isMobile && mobileChrome && <MobileDrawerDock {...mobileChrome} />}
    </aside>
  );
}
