import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Clock, Folders, MessageSquare, PanelLeftOpen, Search, SquarePen, Users, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { resolveBuddyPresence, useExecutorPresence } from '../executorPresence';
import { resolveHorizontalScrollEdges, type HorizontalScrollEdges } from '../responsive';
import type { BuddyProfile } from '../types';
import { AccountAvatarButton, type ServerConnectionState } from './AccountAvatarButton';
import { BuddyAvatar } from './BuddyAvatar';
import { isImeComposing } from '../ime';

export function SidebarToggleButton({
  needsYouCount = 0,
  shortcutLabel,
  onClick,
}: {
  needsYouCount?: number;
  shortcutLabel: string;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const label =
    needsYouCount > 0
      ? t('nav.showSidebarUnread', { count: needsYouCount })
      : t('nav.showSidebar', { shortcut: shortcutLabel });

  return (
    <button
      type="button"
      className="nara-icon-btn nara-sidebar-toggle-btn"
      onClick={onClick}
      title={label}
      aria-label={label}
    >
      <PanelLeftOpen size={17} />
      {needsYouCount > 0 && <span className="nara-sidebar-toggle-dot" aria-hidden="true" />}
    </button>
  );
}

export interface MobileDrawerChromeProps {
  title: string;
  navSection: 'buddy' | 'threads' | 'automations' | 'projects' | 'status' | 'settings' | 'usage';
  buddies: BuddyProfile[];
  activeBuddyId: string | null;
  initials: string;
  accountAvatarUrl?: string | null;
  accountTitle: string;
  accountOpen: boolean;
  accountTriggerRef: RefObject<HTMLButtonElement | null>;
  connectionAlert: 'offline' | 'warn' | null;
  serverConnectionState: ServerConnectionState;
  onlineRunnerCount: number;
  threadsNeedsYouCount: number;
  automationsAlertCount: number;
  automationsRunningCount?: number;
  canCreateThread: boolean;
  searchOpen: boolean;
  searchQuery: string;
  newsSlot?: ReactNode;
  onSelectBuddy: (buddy: BuddyProfile) => void;
  onSelectBuddies: () => void;
  onSelectThreads: () => void;
  onSelectAutomations: () => void;
  onSelectProjects: () => void;
  onToggleAccount: () => void;
  onCloseDrawer: () => void;
  onToggleSearch: () => void;
  onSearchChange: (q: string) => void;
  onCloseSearch: () => void;
  onNewThread: () => void;
}

export function MobileDrawerHeader({
  title,
  navSection,
  buddies,
  activeBuddyId,
  initials,
  accountAvatarUrl,
  accountTitle,
  accountOpen,
  accountTriggerRef,
  connectionAlert,
  serverConnectionState,
  onlineRunnerCount,
  newsSlot,
  onSelectBuddy,
  onToggleAccount,
  onCloseDrawer,
}: Pick<
  MobileDrawerChromeProps,
  | 'title'
  | 'navSection'
  | 'buddies'
  | 'activeBuddyId'
  | 'initials'
  | 'accountAvatarUrl'
  | 'accountTitle'
  | 'accountOpen'
  | 'accountTriggerRef'
  | 'connectionAlert'
  | 'serverConnectionState'
  | 'onlineRunnerCount'
  | 'newsSlot'
  | 'onSelectBuddy'
  | 'onToggleAccount'
  | 'onCloseDrawer'
>) {
  const { t } = useI18n();
  const resolvePresence = useExecutorPresence();

  return (
    <div className="nara-mobile-drawer-head">
      <div className="nara-mobile-drawer-title">{title}</div>
      <div className="nara-mobile-drawer-actions">
        {buddies.length > 0 && (
          <div className="nara-mobile-buddy-pill" role="group" aria-label={t('nav.buddies')}>
            {buddies.map((buddy) => {
              const isSelected = navSection === 'buddy' && activeBuddyId === buddy.id;
              return (
                <button
                  key={buddy.id}
                  type="button"
                  className={`nara-mobile-buddy-btn ${isSelected ? 'active' : ''}`}
                  onClick={() => onSelectBuddy(buddy)}
                  title={
                    resolveBuddyPresence(resolvePresence, buddy) === 'offline'
                      ? t('buddy.offlineLabel', { name: buddy.name })
                      : buddy.name
                  }
                  aria-label={t('buddy.ariaLabel', { name: buddy.name })}
                  aria-pressed={isSelected}
                >
                  <BuddyAvatar buddy={buddy} size={26} />
                  {buddy.needsYou ? (
                    <span className="nara-rail-buddy-dot needs" />
                  ) : buddy.running ? (
                    <span className="nara-rail-buddy-dot running" />
                  ) : null}
                </button>
              );
            })}
          </div>
        )}

        {newsSlot}

        <AccountAvatarButton
          buttonRef={accountTriggerRef}
          className="nara-mobile-avatar-btn"
          initials={initials}
          avatarUrl={accountAvatarUrl}
          displayName={accountTitle}
          accountOpen={accountOpen}
          connectionState={serverConnectionState}
          onlineRunnerCount={onlineRunnerCount}
          partialSyncWarning={connectionAlert === 'warn'}
          onClick={onToggleAccount}
        />

        <button
          type="button"
          className="nara-icon-btn nara-mobile-drawer-close"
          onClick={onCloseDrawer}
          title={t('nav.closeDrawer')}
          aria-label={t('nav.closeDrawer')}
        >
          <X size={16} />
        </button>
      </div>
    </div>
  );
}

export function MobileDrawerDock({
  navSection,
  buddies,
  threadsNeedsYouCount,
  automationsAlertCount,
  automationsRunningCount = 0,
  canCreateThread,
  searchOpen,
  searchQuery,
  searchInputRef,
  onSelectBuddies,
  onSelectThreads,
  onSelectAutomations,
  onSelectProjects,
  onToggleSearch,
  onSearchChange,
  onCloseSearch,
  onSubmitSearch,
  onFocusFirstResult,
  onNewThread,
}: Pick<
  MobileDrawerChromeProps,
  | 'navSection'
  | 'buddies'
  | 'threadsNeedsYouCount'
  | 'automationsAlertCount'
  | 'automationsRunningCount'
  | 'canCreateThread'
  | 'searchOpen'
  | 'searchQuery'
  | 'onSelectBuddies'
  | 'onSelectThreads'
  | 'onSelectAutomations'
  | 'onSelectProjects'
  | 'onToggleSearch'
  | 'onSearchChange'
  | 'onCloseSearch'
  | 'onNewThread'
> & {
  searchInputRef?: RefObject<HTMLInputElement | null>;
  onSubmitSearch?: () => void;
  onFocusFirstResult?: () => boolean;
}) {
  const { t } = useI18n();
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const [scrollEdges, setScrollEdges] = useState<HorizontalScrollEdges>({ left: false, right: false });

  const syncScrollEdges = useCallback(() => {
    const container = tabsRef.current;
    if (!container) {
      setScrollEdges((prev) => (prev.left || prev.right ? { left: false, right: false } : prev));
      return;
    }
    const next = resolveHorizontalScrollEdges(
      container.scrollLeft,
      container.clientWidth,
      container.scrollWidth,
    );
    setScrollEdges((prev) =>
      prev.left === next.left && prev.right === next.right ? prev : next,
    );
  }, []);

  useLayoutEffect(() => {
    if (searchOpen) return;
    const container = tabsRef.current;
    if (!container) return;

    const revealActiveTab = () => {
      const activeTab = container.querySelector<HTMLElement>('[aria-current="page"]');
      if (activeTab && typeof activeTab.scrollIntoView === 'function') {
        activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    };

    revealActiveTab();
    syncScrollEdges();

    let prevClientWidth = container.clientWidth;

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      if (container.scrollWidth <= container.clientWidth + 1) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || e.deltaY === 0) return;
      const prevLeft = container.scrollLeft;
      container.scrollLeft += e.deltaY;
      if (container.scrollLeft !== prevLeft) {
        e.preventDefault();
        syncScrollEdges();
      }
    };

    container.addEventListener('wheel', handleWheel, { passive: false });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        const nextWidth = container.clientWidth;
        if (nextWidth > 0 && (prevClientWidth === 0 || nextWidth < prevClientWidth)) {
          revealActiveTab();
        }
        prevClientWidth = nextWidth;
        syncScrollEdges();
      });
      observer.observe(container);
    }

    return () => {
      container.removeEventListener('wheel', handleWheel);
      observer?.disconnect();
    };
  }, [searchOpen, navSection, buddies.length, syncScrollEdges]);

  const buddiesNeedsYou = buddies.some((b) => b.needsYou);
  const buddiesRunning = buddies.some((b) => b.running);
  const threadsStatusDesc = threadsNeedsYouCount > 0 ? t('threads.needYou') : undefined;
  const buddiesStatusDesc = buddiesNeedsYou
    ? t('threads.needYou')
    : buddiesRunning
      ? t('threads.running')
      : undefined;
  const automationsStatusDesc =
    automationsAlertCount > 0
      ? t('automations.filter.failed')
      : automationsRunningCount > 0
        ? t('automations.status.running')
        : undefined;
  const tabsClassName = [
    'nara-mobile-dock-tabs',
    scrollEdges.left ? 'can-scroll-left' : '',
    scrollEdges.right ? 'can-scroll-right' : '',
  ]
    .filter(Boolean)
    .join(' ');

  if (searchOpen) {
    return (
      <div className="nara-mobile-dock nara-mobile-dock-search">
        <div className="nara-mobile-search-field">
          <Search size={16} className="nara-mobile-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            className="nara-mobile-search-input"
            placeholder={t('threads.searchShort')}
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (searchQuery) {
                  onSearchChange('');
                } else {
                  onCloseSearch();
                }
              } else if (e.key === 'Enter' && onSubmitSearch) {
                e.preventDefault();
                onSubmitSearch();
              } else if (
                e.key === 'ArrowDown' &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                !e.shiftKey &&
                onFocusFirstResult?.()
              ) {
                e.preventDefault();
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="nara-mobile-search-clear"
              onClick={() => onSearchChange('')}
              aria-label={t('threads.clearSearch')}
            >
              <X size={14} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="nara-mobile-dock-close-search"
          onClick={onCloseSearch}
          aria-label={t('threads.closeSearch')}
          title={t('threads.closeSearch')}
        >
          <X size={18} />
        </button>
      </div>
    );
  }

  return (
    <div className="nara-mobile-dock">
      <div
        ref={tabsRef}
        className={tabsClassName}
        role="navigation"
        aria-label={t('nav.primary')}
        onScroll={syncScrollEdges}
      >
        <button
          type="button"
          className={`nara-mobile-dock-tab ${navSection === 'threads' ? 'active' : ''}`}
          onClick={onSelectThreads}
          aria-current={navSection === 'threads' ? 'page' : undefined}
          aria-description={threadsStatusDesc}
        >
          <span className="nara-mobile-dock-tab-icon">
            <MessageSquare size={18} />
            {threadsNeedsYouCount > 0 && (
              <span className="nara-mobile-dock-badge needs" aria-hidden="true" />
            )}
          </span>
          <span className="nara-mobile-dock-tab-label">{t('nav.threads')}</span>
        </button>

        {buddies.length > 0 && (
          <button
            type="button"
            className={`nara-mobile-dock-tab ${navSection === 'buddy' ? 'active' : ''}`}
            onClick={onSelectBuddies}
            aria-current={navSection === 'buddy' ? 'page' : undefined}
            aria-description={buddiesStatusDesc}
          >
            <span className="nara-mobile-dock-tab-icon">
              <Users size={18} />
              {buddiesNeedsYou ? (
                <span className="nara-mobile-dock-badge needs" aria-hidden="true" />
              ) : buddiesRunning ? (
                <span className="nara-mobile-dock-badge running" aria-hidden="true" />
              ) : null}
            </span>
            <span className="nara-mobile-dock-tab-label">{t('nav.buddies')}</span>
          </button>
        )}

        <button
          type="button"
          className={`nara-mobile-dock-tab ${navSection === 'automations' ? 'active' : ''}`}
          onClick={onSelectAutomations}
          aria-current={navSection === 'automations' ? 'page' : undefined}
          aria-description={automationsStatusDesc}
        >
          <span className="nara-mobile-dock-tab-icon">
            <Clock size={18} />
            {automationsAlertCount > 0 ? (
              <span className="nara-mobile-dock-badge offline" aria-hidden="true" />
            ) : automationsRunningCount > 0 ? (
              <span className="nara-mobile-dock-badge running" aria-hidden="true" />
            ) : null}
          </span>
          <span className="nara-mobile-dock-tab-label">{t('nav.automations')}</span>
        </button>

        <button
          type="button"
          className={`nara-mobile-dock-tab ${navSection === 'projects' ? 'active' : ''}`}
          onClick={onSelectProjects}
          aria-current={navSection === 'projects' ? 'page' : undefined}
        >
          <span className="nara-mobile-dock-tab-icon">
            <Folders size={18} />
          </span>
          <span className="nara-mobile-dock-tab-label">{t('nav.projects')}</span>
        </button>
      </div>

      <div className="nara-mobile-dock-actions">
        <button
          type="button"
          className="nara-mobile-squircle secondary"
          onClick={onToggleSearch}
          aria-label={t('threads.searchShort')}
          title={t('threads.searchShort')}
        >
          <Search size={19} />
        </button>
        <button
          type="button"
          className="nara-mobile-squircle primary"
          onClick={onNewThread}
          disabled={!canCreateThread}
          aria-label={canCreateThread ? t('home.newThread') : t('threads.noOnlineDevices')}
          title={canCreateThread ? t('home.newThread') : t('threads.noOnlineDevices')}
        >
          <SquarePen size={19} />
        </button>
      </div>
    </div>
  );
}
