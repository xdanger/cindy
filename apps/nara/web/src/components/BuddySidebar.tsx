import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  MessageSquare,
  PanelLeftClose,
  Search,
  Settings2,
  X,
} from 'lucide-react';
import { formatThreadDisplayTitle, useI18n } from '../i18n';
import { isImeComposing } from '../ime';
import { isBuddyMainThread, listThreadsForBuddy } from '../net/buddies';
import type { BuddyProfile, UnifiedThread } from '../types';
import { BuddyAvatar } from './BuddyAvatar';
import {
  MobileDrawerDock,
  MobileDrawerHeader,
  type MobileDrawerChromeProps,
} from './MobileDrawerChrome';
import { resolveContextMenuAnchor, resolveThreadMenuCapabilities } from '../threadContextMenuModel';
import { InlineThreadRename } from './ThreadContextMenu';
import { focusFirstThreadListRow, handleThreadListKeyDown } from '../threadListNavigation';
import { resolveBuddyPresence, useExecutorPresence } from '../executorPresence';

function threadMatchesQuery(thread: UnifiedThread, query: string): boolean {
  return (
    thread.title.toLowerCase().includes(query) ||
    (thread.preview?.toLowerCase().includes(query) ?? false) ||
    thread.executorName.toLowerCase().includes(query)
  );
}

function buddyMatchesQuery(
  buddy: BuddyProfile,
  buddyThreads: readonly UnifiedThread[],
  rawQuery: string,
): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (
    buddy.name.toLowerCase().includes(q) ||
    (buddy.description?.toLowerCase().includes(q) ?? false) ||
    buddy.executorName.toLowerCase().includes(q)
  ) {
    return true;
  }
  return buddyThreads.some((t) => threadMatchesQuery(t, q));
}

export function BuddySidebar({
  buddies,
  threads,
  activeBuddyId,
  activeThreadId = null,
  toggleSidebarShortcut,
  isMobile = false,
  mobileChrome,
  sidebarBottomSlot,
  onToggleSidebar,
  onSelectBuddy,
  onSelectThread,
  onOpenBuddySettings,
  contextMenuThreadId = null,
  renamingThreadId = null,
  onCommitRenameThread,
  onCancelRenameThread,
  onRenameError,
  onThreadContextMenu,
  onArchiveToggleThread,
}: {
  buddies: readonly BuddyProfile[];
  threads: readonly UnifiedThread[];
  activeBuddyId: string | null;
  activeThreadId?: string | null;
  toggleSidebarShortcut: string;
  isMobile?: boolean;
  mobileChrome?: MobileDrawerChromeProps;
  sidebarBottomSlot?: ReactNode;
  onToggleSidebar: () => void;
  onSelectBuddy: (buddy: BuddyProfile) => void;
  onSelectThread?: (buddy: BuddyProfile, thread: UnifiedThread) => void;
  onOpenBuddySettings?: (buddy: BuddyProfile, deviceId?: string) => void;
  contextMenuThreadId?: string | null;
  renamingThreadId?: string | null;
  onCommitRenameThread?: (thread: UnifiedThread, nextTitle: string) => void | Promise<void>;
  onCancelRenameThread?: () => void;
  onRenameError?: (message: string) => void;
  onThreadContextMenu?: (
    thread: UnifiedThread,
    position: { x: number; y: number },
    isMain: boolean,
  ) => void;
  onArchiveToggleThread?: (thread: UnifiedThread) => void;
}) {
  const { t } = useI18n();
  const resolvePresence = useExecutorPresence();
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (searchOpen || (isMobile && mobileChrome?.searchOpen)) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen, isMobile, mobileChrome?.searchOpen]);

  const query = isMobile ? (mobileChrome?.searchQuery ?? '') : searchOpen ? searchQuery : '';
  const trimmedQuery = query.trim().toLowerCase();
  const buddyThreadsById = useMemo(() => {
    const map = new Map<string, UnifiedThread[]>();
    for (const buddy of buddies) {
      map.set(buddy.id, listThreadsForBuddy(threads, buddy));
    }
    return map;
  }, [buddies, threads]);
  const visibleBuddies = useMemo(
    () => buddies.filter((buddy) => buddyMatchesQuery(buddy, buddyThreadsById.get(buddy.id) ?? [], query)),
    [buddies, buddyThreadsById, query],
  );

  const hideLabel = t('nav.hideSidebar', { shortcut: toggleSidebarShortcut });

  return (
    <aside
      className={`nara-sidebar ${isMobile ? 'is-mobile' : ''}`}
      aria-label={t('nav.buddies')}
    >
      {isMobile && mobileChrome ? (
        <MobileDrawerHeader {...mobileChrome} title={t('nav.buddies')} />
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
          <div className="nara-sidebar-top-right">
            <button
              type="button"
              className={`nara-icon-btn ${searchOpen ? 'active' : ''}`}
              onClick={() => {
                setSearchOpen((open) => {
                  if (open) setSearchQuery('');
                  return !open;
                });
              }}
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
                placeholder={t('buddy.searchPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    if (searchQuery) setSearchQuery('');
                    else setSearchOpen(false);
                  } else if (e.key === 'Enter' && visibleBuddies[0]) {
                    e.preventDefault();
                    onSelectBuddy(visibleBuddies[0]);
                  } else if (
                    e.key === 'ArrowDown' &&
                    !e.metaKey &&
                    !e.ctrlKey &&
                    !e.altKey &&
                    !e.shiftKey
                  ) {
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
        onContextMenu={(e) => {
          e.preventDefault();
        }}
        onKeyDown={(e) => {
          if (contextMenuThreadId) return;
          handleThreadListKeyDown(e);
        }}
      >
        {visibleBuddies.length === 0 ? (
          <div className="nara-empty-muted">
            {query.trim() ? t('buddy.emptyFiltered') : t('buddy.listEmpty')}
          </div>
        ) : (
          visibleBuddies.map((buddy) => {
            const active = buddy.id === activeBuddyId;
            const presence = resolveBuddyPresence(resolvePresence, buddy);
            const allBuddyThreads = buddyThreadsById.get(buddy.id) ?? [];
            const primaryThread = allBuddyThreads[0] ?? null;
            const secondaryThreads = allBuddyThreads.slice(1);
            const activeSecondary = Boolean(
              activeThreadId && secondaryThreads.some((item) => item.id === activeThreadId),
            );
            const rowActive = active && !activeSecondary;
            const matchingSecondaries = trimmedQuery
              ? secondaryThreads.filter((item) => threadMatchesQuery(item, trimmedQuery))
              : secondaryThreads;
            const showSecondaries =
              secondaryThreads.length > 0 &&
              (active || activeSecondary || (Boolean(trimmedQuery) && matchingSecondaries.length > 0));
            const displayedSecondaries =
              trimmedQuery && matchingSecondaries.length > 0 ? matchingSecondaries : secondaryThreads;
            const isContextOpen = Boolean(primaryThread && contextMenuThreadId === primaryThread.id);
            const preview = primaryThread?.preview?.trim() || buddy.description?.trim() || null;
            const offline = presence === 'offline';
            const rowTitle = offline
              ? t('buddy.offlineLabel', { name: buddy.name })
              : buddy.name;
            const dotClass =
              presence === 'online'
                ? 'online'
                : presence === 'checking'
                  ? 'pulsing'
                  : '';
            const multiDevice = (buddy.memberKeys?.length ?? 1) > 1;

            return (
              <div key={buddy.id} role="listitem" className="nara-buddy-group">
                <div
                  className={`nara-thread-row-wrap nara-buddy-row-wrap ${active ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    className={`nara-thread-row nara-buddy-row ${rowActive ? 'active' : ''} ${activeSecondary ? 'has-active-child' : ''} ${buddy.needsYou ? 'needs-you' : ''} ${offline ? 'is-offline' : ''} ${isContextOpen ? 'context-open' : ''}`}
                    onClick={() => onSelectBuddy(buddy)}
                    onContextMenu={(e) => {
                      if (!onThreadContextMenu || !primaryThread) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onThreadContextMenu(
                        primaryThread,
                        resolveContextMenuAnchor(e),
                        isBuddyMainThread(buddy, primaryThread.id),
                      );
                    }}
                    title={rowTitle}
                    aria-current={rowActive ? 'page' : undefined}
                  >
                    <div className={`nara-buddy-row-avatar-wrap ${offline ? 'offline' : ''}`}>
                      <BuddyAvatar buddy={buddy} size={30} />
                      {buddy.needsYou ? (
                        <span className="nara-buddy-row-state-dot needs" aria-hidden="true" />
                      ) : buddy.running ? (
                        <span className="nara-buddy-row-state-dot running" aria-hidden="true" />
                      ) : null}
                    </div>
                    <div className="nara-thread-body">
                      <div className="nara-buddy-row-head">
                        <span className="nara-thread-title">{buddy.name}</span>
                        <span className="nara-buddy-row-device">
                          <span className={`nara-dot ${dotClass}`.trim()} />
                          <span className="nara-buddy-top-device">{buddy.executorName}</span>
                        </span>
                      </div>
                      {preview && <div className="nara-thread-preview">{preview}</div>}
                    </div>
                  </button>
                  {onOpenBuddySettings && (
                    <button
                      type="button"
                      className="nara-icon-btn nara-buddy-row-settings-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenBuddySettings(buddy, buddy.executorId);
                      }}
                      title={t('buddy.settings.open')}
                      aria-label={t('buddy.settings.openFor', { name: buddy.name })}
                    >
                      <Settings2 size={14} />
                    </button>
                  )}
                </div>
                {showSecondaries && onSelectThread && (
                  <div className="nara-buddy-subthreads">
                    {displayedSecondaries.map((thread) => {
                      const subActive = thread.id === activeThreadId;
                      const isMain = isBuddyMainThread(buddy, thread.id);
                      const isRenaming = !isMain && renamingThreadId === thread.id;
                      const subContextOpen = contextMenuThreadId === thread.id;
                      const subTitle =
                        formatThreadDisplayTitle(thread.title, t) ||
                        t('buddy.mainChat', { name: buddy.name });
                      const caps = resolveThreadMenuCapabilities(thread, {
                        isMainBuddyThread: isMain,
                      });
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
                        : t(
                            archiveAction === 'unarchive'
                              ? 'threadMenu.unarchive'
                              : 'threadMenu.archive',
                          );
                      if (isRenaming) {
                        return (
                          <div
                            key={thread.id}
                            className={`nara-thread-row nara-buddy-subthread-row editing ${subActive ? 'active' : ''}`}
                          >
                            <span className="nara-buddy-subthread-icon" aria-hidden="true">
                              <MessageSquare size={12} />
                            </span>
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
                          className={`nara-thread-row-wrap nara-buddy-subthread-wrap ${archiveAction ? 'has-action' : ''}`}
                          onContextMenu={(e) => {
                            if (!onThreadContextMenu) return;
                            e.preventDefault();
                            e.stopPropagation();
                            onThreadContextMenu(thread, resolveContextMenuAnchor(e), isMain);
                          }}
                        >
                          <button
                            type="button"
                            className={`nara-thread-row nara-buddy-subthread-row ${subActive ? 'active' : ''} ${thread.needsYou ? 'needs-you' : ''} ${subContextOpen ? 'context-open' : ''}`}
                            onClick={() => onSelectThread(buddy, thread)}
                            title={subTitle}
                            aria-current={subActive ? 'page' : undefined}
                          >
                            <span className="nara-buddy-subthread-icon" aria-hidden="true">
                              {thread.needsYou ? (
                                <span className="nara-needs-dot" />
                              ) : thread.running ? (
                                <span className="nara-running-dot" />
                              ) : (
                                <MessageSquare size={12} />
                              )}
                            </span>
                            <span className="nara-thread-title-row nara-buddy-subthread-main">
                              <span className="nara-buddy-subthread-title">{subTitle}</span>
                              {multiDevice && (
                                <span className="nara-buddy-subthread-device">
                                  {thread.executorName}
                                </span>
                              )}
                            </span>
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
                              {archiveAction === 'unarchive' ? (
                                <ArchiveRestore size={14} />
                              ) : (
                                <Archive size={14} />
                              )}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {sidebarBottomSlot}

      {isMobile && mobileChrome && (
        <MobileDrawerDock
          {...mobileChrome}
          searchInputRef={searchInputRef}
          onSubmitSearch={() => {
            if (visibleBuddies[0]) onSelectBuddy(visibleBuddies[0]);
          }}
          onFocusFirstResult={() => Boolean(focusFirstThreadListRow(listRef.current))}
        />
      )}
    </aside>
  );
}
