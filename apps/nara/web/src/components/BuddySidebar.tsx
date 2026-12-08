import type { ReactNode } from 'react';
import { MessageCircle, PanelLeftClose } from 'lucide-react';
import { formatThreadDisplayTitle, useI18n } from '../i18n';
import type { BuddyProfile, UnifiedThread } from '../types';
import {
  MobileDrawerDock,
  MobileDrawerHeader,
  type MobileDrawerChromeProps,
} from './MobileDrawerChrome';
import { InlineThreadRename } from './ThreadContextMenu';
import { ThreadCrystal } from './ThreadCrystal';
import { resolveContextMenuAnchor } from '../threadContextMenuModel';
import { handleThreadListKeyDown } from '../threadListNavigation';
import { resolveBuddyPresence, useExecutorPresence } from '../executorPresence';

function isImageAvatar(avatar: string | null): boolean {
  if (!avatar) return false;
  return /^(https?:\/\/|data:image\/|\/)/i.test(avatar);
}

export function BuddyAvatar({
  buddy,
  size = 32,
}: {
  buddy: BuddyProfile;
  size?: number;
}) {
  const initials = buddy.name.trim().slice(0, 2).toUpperCase() || 'B';
  const style = buddy.avatarColor
    ? { width: size, height: size, background: buddy.avatarColor, color: '#ffffff' }
    : { width: size, height: size };

  if (isImageAvatar(buddy.avatar)) {
    return (
      <img
        src={buddy.avatar!}
        alt={buddy.name}
        className="nara-buddy-avatar-img"
        style={{ width: size, height: size }}
      />
    );
  }

  const looksLikeEmoji =
    buddy.avatar && buddy.avatar.length <= 4 && !/^[a-zA-Z0-9_-]+$/.test(buddy.avatar);

  return (
    <span className="nara-buddy-avatar-fallback" style={style}>
      {looksLikeEmoji ? buddy.avatar : initials}
    </span>
  );
}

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
}) {
  const { t } = useI18n();
  const resolvePresence = useExecutorPresence();
  const buddyPresence = resolveBuddyPresence(resolvePresence, buddy);
  const hideLabel = t('nav.hideSidebar', { shortcut: toggleSidebarShortcut });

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
        {threads.length === 0 ? (
          <div className="nara-empty-muted">{t('buddy.empty', { name: buddy.name })}</div>
        ) : (
          threads.map((thread) => {
            const active = thread.id === selectedThreadId;
            const isMain = thread.id === buddy.canonicalThreadId;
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
            const displayTitle = isMain
              ? t('buddy.mainChat', { name: buddy.name })
              : formatThreadDisplayTitle(thread.title, t);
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
              <button
                key={thread.id}
                type="button"
                role="listitem"
                className={`nara-thread-row ${active ? 'active' : ''} ${thread.needsYou ? 'needs-you' : ''} ${isContextOpen ? 'context-open' : ''}`}
                onClick={() => onSelectThread(thread)}
                onContextMenu={(e) => {
                  if (!onThreadContextMenu) return;
                  e.preventDefault();
                  e.stopPropagation();
                  onThreadContextMenu(thread, resolveContextMenuAnchor(e), isMain);
                }}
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
                  <div className="nara-thread-title">{displayTitle}</div>
                  {thread.preview && <div className="nara-thread-preview">{thread.preview}</div>}
                </div>
              </button>
            );
          })
        )}
      </div>

      {sidebarBottomSlot}

      {isMobile && mobileChrome && <MobileDrawerDock {...mobileChrome} />}
    </aside>
  );
}
