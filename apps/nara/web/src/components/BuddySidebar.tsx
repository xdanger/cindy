import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  Circle,
  CircleCheck,
  Clock,
  PanelLeftClose,
  Search,
  Settings2,
  X,
} from 'lucide-react';
import type { PartnerTaskStatus } from '@cindy/maker-shared/partner-workspace-tasks';
import { formatThreadDisplayTitle, useI18n, type MessageKey } from '../i18n';
import { isImeComposing } from '../ime';
import { isBuddyMainThread, pickPrimaryThreadForBuddy } from '../net/buddies';
import {
  BUDDY_DISPATCHED_TASKS_COLLAPSED_LIMIT,
  buildDispatchedTasksByBuddy,
  nextBuddyTaskSnoozeExpiryMs,
  type BuddyDispatchedTaskItem,
} from '../net/buddyTasks';
import type { BuddyProfile, UnifiedThread } from '../types';
import { useMinuteClock } from '../useMinuteClock';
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

const MAX_TIMEOUT_MS = 2_147_483_647;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

function formatCompactRelativeTime(
  timestampAt: number,
  nowMs: number,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  if (!Number.isFinite(timestampAt) || timestampAt <= 0) return '';
  const diffMs = Math.max(0, nowMs - timestampAt);
  if (diffMs < MINUTE_MS) return t('time.compact.now');
  if (diffMs < HOUR_MS) {
    return t('time.compact.minute', { count: Math.max(1, Math.floor(diffMs / MINUTE_MS)) });
  }
  if (diffMs < DAY_MS) {
    return t('time.compact.hour', { count: Math.floor(diffMs / HOUR_MS) });
  }
  if (diffMs < WEEK_MS) {
    return t('time.compact.day', { count: Math.floor(diffMs / DAY_MS) });
  }
  if (diffMs < MONTH_MS) {
    return t('time.compact.week', { count: Math.floor(diffMs / WEEK_MS) });
  }
  if (diffMs < YEAR_MS) {
    return t('time.compact.month', { count: Math.floor(diffMs / MONTH_MS) });
  }
  return t('time.compact.year', { count: Math.floor(diffMs / YEAR_MS) });
}

function buddyTaskStatusLabel(
  status: PartnerTaskStatus,
  unreadDone: boolean,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string | null {
  if (status === 'error') return t('buddy.tasks.status.error');
  if (status === 'awaiting') return t('buddy.tasks.status.awaiting');
  if (status === 'running') return t('buddy.tasks.status.running');
  if (status === 'pending') return unreadDone ? t('buddy.tasks.status.unreadDone') : null;
  if (status === 'snoozed') return t('buddy.tasks.status.snoozed');
  return t('buddy.tasks.status.done');
}

function BuddyTaskStatusIcon({
  status,
  unreadDone,
}: {
  status: PartnerTaskStatus;
  unreadDone: boolean;
}) {
  if (status === 'error') {
    return <span className="nara-buddy-task-dot is-error" />;
  }
  if (status === 'awaiting') {
    return <span className="nara-needs-dot" />;
  }
  if (status === 'running') {
    return <span className="nara-working-light" />;
  }
  if (status === 'pending') {
    return unreadDone ? (
      <span className="nara-buddy-task-dot is-done" />
    ) : (
      <Circle size={10} strokeWidth={1.85} />
    );
  }
  if (status === 'snoozed') {
    return <Clock size={12} strokeWidth={1.85} />;
  }
  return <CircleCheck size={12} strokeWidth={1.9} className="nara-buddy-task-done-icon" />;
}

function threadMatchesQuery(thread: UnifiedThread, query: string): boolean {
  return (
    thread.title.toLowerCase().includes(query) ||
    (thread.preview?.toLowerCase().includes(query) ?? false) ||
    thread.executorName.toLowerCase().includes(query)
  );
}

function buddyMatchesQuery(
  buddy: BuddyProfile,
  primaryThread: UnifiedThread | null,
  dispatchedTasks: readonly BuddyDispatchedTaskItem[],
  rawQuery: string,
): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (
    buddy.name.toLowerCase().includes(q) ||
    (buddy.description?.toLowerCase().includes(q) ?? false) ||
    (buddy.lastMessagePreview?.toLowerCase().includes(q) ?? false) ||
    buddy.executorName.toLowerCase().includes(q) ||
    (primaryThread != null && threadMatchesQuery(primaryThread, q))
  ) {
    return true;
  }
  return dispatchedTasks.some((item) => threadMatchesQuery(item.thread, q));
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
    buddyId?: string,
  ) => void;
  onArchiveToggleThread?: (thread: UnifiedThread) => void;
}) {
  const { t, tp } = useI18n();
  const resolvePresence = useExecutorPresence();
  const minuteNow = useMinuteClock();
  const [snoozeTickMs, setSnoozeTickMs] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [manualExpand, setManualExpand] = useState<Record<string, boolean>>({});
  const [showAllByBuddy, setShowAllByBuddy] = useState<Record<string, boolean>>({});
  const [enteringBuddyId, setEnteringBuddyId] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastAutoRevealedThreadIdRef = useRef<string | null>(null);

  const effectiveNowMs = Math.max(minuteNow, snoozeTickMs);
  const nextSnoozeAt = useMemo(
    () => nextBuddyTaskSnoozeExpiryMs(threads, effectiveNowMs),
    [threads, effectiveNowMs],
  );

  useEffect(() => {
    if (nextSnoozeAt === null) return;
    const delay = Math.min(Math.max(50, nextSnoozeAt - Date.now() + 50), MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      setSnoozeTickMs(Date.now());
    }, delay);
    return () => clearTimeout(timer);
  }, [nextSnoozeAt]);

  useEffect(() => {
    if (searchOpen || (isMobile && mobileChrome?.searchOpen)) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen, isMobile, mobileChrome?.searchOpen]);

  const query = isMobile ? (mobileChrome?.searchQuery ?? '') : searchOpen ? searchQuery : '';
  const trimmedQuery = query.trim().toLowerCase();

  const primaryThreadByBuddyId = useMemo(() => {
    const map = new Map<string, UnifiedThread | null>();
    for (const buddy of buddies) {
      map.set(buddy.id, pickPrimaryThreadForBuddy(threads, buddy));
    }
    return map;
  }, [buddies, threads]);

  const dispatchedTasksByBuddyId = useMemo(
    () => buildDispatchedTasksByBuddy(buddies, threads, effectiveNowMs),
    [buddies, threads, effectiveNowMs],
  );

  useEffect(() => {
    if (!activeThreadId) {
      lastAutoRevealedThreadIdRef.current = null;
      return;
    }
    const isNewSelection = lastAutoRevealedThreadIdRef.current !== activeThreadId;
    for (const [buddyId, tasks] of dispatchedTasksByBuddyId) {
      const idx = tasks.findIndex((item) => item.thread.id === activeThreadId);
      if (idx < 0) continue;
      lastAutoRevealedThreadIdRef.current = activeThreadId;
      if (isNewSelection) {
        setManualExpand((prev) => {
          if (prev[buddyId] !== false) return prev;
          const next = { ...prev };
          delete next[buddyId];
          return next;
        });
      }
      if (idx >= BUDDY_DISPATCHED_TASKS_COLLAPSED_LIMIT) {
        setShowAllByBuddy((prev) => {
          if (prev[buddyId] === true) return prev;
          if (!isNewSelection && prev[buddyId] === false) return prev;
          return { ...prev, [buddyId]: true };
        });
      }
      return;
    }
    if (isNewSelection) {
      lastAutoRevealedThreadIdRef.current = null;
    }
  }, [activeThreadId, dispatchedTasksByBuddyId]);

  const visibleBuddies = useMemo(
    () =>
      buddies.filter((buddy) =>
        buddyMatchesQuery(
          buddy,
          primaryThreadByBuddyId.get(buddy.id) ?? null,
          dispatchedTasksByBuddyId.get(buddy.id) ?? [],
          query,
        ),
      ),
    [buddies, primaryThreadByBuddyId, dispatchedTasksByBuddyId, query],
  );

  const toggleBuddyExpand = (buddyId: string, currentlyExpanded: boolean) => {
    const nextExpanded = !currentlyExpanded;
    setManualExpand((prev) => ({ ...prev, [buddyId]: nextExpanded }));
    setEnteringBuddyId(nextExpanded ? buddyId : null);
  };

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
            const primaryThread = primaryThreadByBuddyId.get(buddy.id) ?? null;
            const dispatchedTasks = dispatchedTasksByBuddyId.get(buddy.id) ?? [];
            const hasTasks = dispatchedTasks.length > 0 && Boolean(onSelectThread);
            const activeTask = Boolean(
              activeThreadId && dispatchedTasks.some((item) => item.thread.id === activeThreadId),
            );
            const rowActive = active && !activeTask;
            const matchingTasks = trimmedQuery
              ? dispatchedTasks.filter((item) => threadMatchesQuery(item.thread, trimmedQuery))
              : dispatchedTasks;
            const forceExpandForSearch = Boolean(trimmedQuery) && matchingTasks.length > 0;
            const expanded = hasTasks
              ? forceExpandForSearch
                ? true
                : buddy.id in manualExpand
                  ? Boolean(manualExpand[buddy.id])
                  : activeTask
              : false;
            const displayedTasks = forceExpandForSearch ? matchingTasks : dispatchedTasks;
            const showAll = forceExpandForSearch || Boolean(showAllByBuddy[buddy.id]);
            const visibleTasks = showAll
              ? displayedTasks
              : displayedTasks.slice(0, BUDDY_DISPATCHED_TASKS_COLLAPSED_LIMIT);
            const hiddenTaskCount = Math.max(
              0,
              displayedTasks.length - BUDDY_DISPATCHED_TASKS_COLLAPSED_LIMIT,
            );
            const isContextOpen = Boolean(primaryThread && contextMenuThreadId === primaryThread.id);
            const preview =
              primaryThread?.preview?.trim() ||
              buddy.lastMessagePreview?.trim() ||
              buddy.description?.trim() ||
              null;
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
            const expandLabel = expanded
              ? t('buddy.tasks.collapse')
              : tp(dispatchedTasks.length, 'buddy.tasks.countOne', 'buddy.tasks.countOther');

            return (
              <div key={buddy.id} role="listitem" className="nara-buddy-group">
                <div
                  className={`nara-thread-row-wrap nara-buddy-row-wrap ${active || activeTask ? 'active' : ''}`}
                >
                  <button
                    type="button"
                    className={`nara-thread-row nara-buddy-row ${hasTasks ? 'has-tasks' : ''} ${rowActive ? 'active' : ''} ${activeTask ? 'has-active-child' : ''} ${buddy.needsYou ? 'needs-you' : ''} ${offline ? 'is-offline' : ''} ${isContextOpen ? 'context-open' : ''}`}
                    onClick={() => onSelectBuddy(buddy)}
                    onKeyDown={(e) => {
                      if (!hasTasks || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
                      if (e.key === 'ArrowRight' && !expanded) {
                        e.preventDefault();
                        toggleBuddyExpand(buddy.id, false);
                      } else if (e.key === 'ArrowLeft' && expanded && !forceExpandForSearch) {
                        e.preventDefault();
                        toggleBuddyExpand(buddy.id, true);
                      }
                    }}
                    onContextMenu={(e) => {
                      if (!onThreadContextMenu || !primaryThread) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onThreadContextMenu(
                        primaryThread,
                        resolveContextMenuAnchor(e),
                        isBuddyMainThread(buddy, primaryThread.id),
                        buddy.id,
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
                  {(onOpenBuddySettings || (hasTasks && !forceExpandForSearch)) && (
                    <div className="nara-buddy-row-actions">
                      {onOpenBuddySettings && (
                        <button
                          type="button"
                          className="nara-icon-btn nara-buddy-row-settings-btn"
                          onMouseDown={(e) => {
                            e.stopPropagation();
                          }}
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
                      {hasTasks && !forceExpandForSearch && (
                        <button
                          type="button"
                          className={`nara-icon-btn nara-buddy-expand-btn ${expanded ? '' : 'collapsed'}`.trim()}
                          aria-expanded={expanded}
                          aria-label={expandLabel}
                          title={expandLabel}
                          onMouseDown={(e) => {
                            e.stopPropagation();
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleBuddyExpand(buddy.id, expanded);
                          }}
                        >
                          <ChevronDown size={13} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {expanded && onSelectThread && (
                  <div
                    className={`nara-buddy-tasks ${enteringBuddyId === buddy.id ? 'is-entering' : ''}`.trim()}
                  >
                    {visibleTasks.map((item) => {
                      const { thread } = item;
                      const taskActive = thread.id === activeThreadId;
                      const isRenaming = renamingThreadId === thread.id;
                      const taskContextOpen = contextMenuThreadId === thread.id;
                      const taskTitle = formatThreadDisplayTitle(thread.title, t);
                      const taskTime = formatCompactRelativeTime(
                        item.isRunning ? effectiveNowMs : item.activityAtMs,
                        effectiveNowMs,
                        t,
                      );
                      const caps = resolveThreadMenuCapabilities(thread, {
                        isMainBuddyThread: false,
                      });
                      const archiveAction =
                        !isMobile && onArchiveToggleThread && !caps.writesBlocked
                          ? caps.canUnarchive
                            ? 'unarchive'
                            : caps.canArchive
                              ? 'archive'
                              : null
                          : null;
                      const archiveBlocked =
                        archiveAction === 'archive' &&
                        (item.isRunning ||
                          thread.running ||
                          (thread.executorOnline && thread.autoContinuePending === true) ||
                          Boolean(thread.orcaWorkers?.some((w) => w.running)));
                      const taskStatusLabel = buddyTaskStatusLabel(item.status, item.unreadDone, t);
                      const archiveLabel = archiveBlocked
                        ? t('threadMenu.archiveRunningBlocked')
                        : t(
                            archiveAction === 'unarchive'
                              ? 'threadMenu.unarchive'
                              : 'threadMenu.archive',
                          );
                      const needsAttention =
                        item.status === 'awaiting' || item.status === 'error';
                      if (isRenaming) {
                        return (
                          <div
                            key={thread.id}
                            className={`nara-thread-row nara-buddy-task-row editing ${taskActive ? 'active' : ''}`}
                          >
                            <span className="nara-buddy-task-status" aria-hidden="true">
                              <BuddyTaskStatusIcon
                                status={item.status}
                                unreadDone={item.unreadDone}
                              />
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
                          className={`nara-thread-row-wrap nara-buddy-task-wrap ${archiveAction ? 'has-action' : ''}`}
                          data-task-status={item.status ?? undefined}
                          onContextMenu={(e) => {
                            if (!onThreadContextMenu) return;
                            e.preventDefault();
                            e.stopPropagation();
                            onThreadContextMenu(thread, resolveContextMenuAnchor(e), false, buddy.id);
                          }}
                        >
                          <button
                            type="button"
                            className={`nara-thread-row nara-buddy-task-row ${taskActive ? 'active' : ''} ${needsAttention ? 'needs-you' : ''} ${item.status === 'done' ? 'is-done' : ''} ${taskContextOpen ? 'context-open' : ''}`}
                            onClick={() => onSelectThread(buddy, thread)}
                            title={taskTitle}
                            aria-current={taskActive ? 'page' : undefined}
                          >
                            <span className="nara-buddy-task-status" aria-hidden="true">
                              <BuddyTaskStatusIcon
                                status={item.status}
                                unreadDone={item.unreadDone}
                              />
                            </span>
                            <span className="nara-buddy-task-main">
                              <span className="nara-buddy-task-title">{taskTitle}</span>
                              {taskStatusLabel && (
                                <span className="nara-sr-only"> ({taskStatusLabel})</span>
                              )}
                              {taskTime && <span className="nara-buddy-task-time">{taskTime}</span>}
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
                    {!forceExpandForSearch && hiddenTaskCount > 0 && (
                      <button
                        type="button"
                        className="nara-buddy-tasks-more"
                        aria-expanded={showAll}
                        onClick={() => {
                          setShowAllByBuddy((prev) => ({ ...prev, [buddy.id]: !showAll }));
                        }}
                      >
                        {showAll
                          ? t('buddy.tasks.showLess')
                          : t('buddy.tasks.showMore', { count: hiddenTaskCount })}
                      </button>
                    )}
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
