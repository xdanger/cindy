import { useCallback, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Clock, MessageSquare, PanelLeftOpen, Search, SquarePen, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { resolveAutomationsNavSignal, resolveThreadsNavSignal } from '../navSignals';
import { resolveHorizontalScrollEdges, type HorizontalScrollEdges } from '../responsive';
import type { BuddyProfile } from '../types';
import { AccountAvatarButton, type ServerConnectionState } from './AccountAvatarButton';
import type { OutboxCount } from '../outbox';
import { OutboxCountsContext, sumUnsent, useUnsentLabel } from './OutboxMark';
import { ThreadCrystal } from './ThreadCrystal';
import { isImeComposing } from '../ime';

export function SidebarToggleButton({
  needsYouCount = 0,
  unsent,
  shortcutLabel,
  onClick,
}: {
  needsYouCount?: number;
  unsent?: Pick<OutboxCount, 'waiting' | 'failed'>;
  shortcutLabel: string;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const unsentLabel = useUnsentLabel()(unsent);
  const label = [
    needsYouCount > 0
      ? t('nav.showSidebarUnread', { count: needsYouCount })
      : t('nav.showSidebar', { shortcut: shortcutLabel }),
    unsentLabel,
  ]
    .filter(Boolean)
    .join(' · ');
  const dot = unsent?.failed
    ? 'is-failed'
    : needsYouCount > 0
      ? 'is-needed'
      : unsentLabel
        ? 'is-waiting'
        : '';

  return (
    <button
      type="button"
      className="nara-icon-btn nara-sidebar-toggle-btn"
      onClick={onClick}
      title={label}
      aria-label={label}
    >
      <PanelLeftOpen size={17} />
      {dot && <span className={`nara-sidebar-toggle-dot ${dot}`} aria-hidden="true" />}
    </button>
  );
}

export interface MobileDrawerChromeProps {
  title: string;
  navSection: 'buddy' | 'threads' | 'automations' | 'projects' | 'status' | 'settings' | 'usage';
  buddies: BuddyProfile[];
  botGroupsNeedsYou?: boolean;
  botGroupsRunning?: boolean;
  initials: string;
  accountAvatarUrl?: string | null;
  accountTitle: string;
  accountOpen: boolean;
  accountTriggerRef: RefObject<HTMLButtonElement | null>;
  connectionAlert: 'offline' | 'warn' | null;
  serverConnectionState: ServerConnectionState;
  onlineRunnerCount: number;
  threadsNeedsYouCount: number;
  threadsRunning?: boolean;
  automationsAlertCount: number;
  automationsRunningCount?: number;
  canCreateThread: boolean;
  searchOpen: boolean;
  searchQuery: string;
  newsSlot?: ReactNode;
  onSelectThreads: () => void;
  onSelectAutomations: () => void;
  onToggleAccount: () => void;
  onCloseDrawer: () => void;
  onHome?: () => void;
  onToggleSearch: () => void;
  onSearchChange: (q: string) => void;
  onCloseSearch: () => void;
  onNewThread: () => void;
}

export function MobileDrawerHeader({
  title,
  initials,
  accountAvatarUrl,
  accountTitle,
  accountOpen,
  accountTriggerRef,
  connectionAlert,
  serverConnectionState,
  onlineRunnerCount,
  newsSlot,
  onToggleAccount,
  onCloseDrawer,
  onHome,
}: Pick<
  MobileDrawerChromeProps,
  | 'title'
  | 'initials'
  | 'accountAvatarUrl'
  | 'accountTitle'
  | 'accountOpen'
  | 'accountTriggerRef'
  | 'connectionAlert'
  | 'serverConnectionState'
  | 'onlineRunnerCount'
  | 'newsSlot'
  | 'onToggleAccount'
  | 'onCloseDrawer'
  | 'onHome'
>) {
  const { t } = useI18n();

  return (
    <div className="nara-mobile-drawer-head">
      {onHome && (
        <button
          type="button"
          className="nara-mobile-home-btn"
          onClick={onHome}
          title={t('home.title')}
          aria-label={t('home.title')}
        >
          <ThreadCrystal running={false} size={24} />
        </button>
      )}
      <div className="nara-mobile-drawer-title">{title}</div>
      <div className="nara-mobile-drawer-actions">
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
          <X size={18} />
        </button>
      </div>
    </div>
  );
}

export function MobileDrawerDock({
  navSection,
  buddies,
  botGroupsNeedsYou = false,
  botGroupsRunning = false,
  threadsNeedsYouCount,
  threadsRunning = false,
  automationsAlertCount,
  automationsRunningCount = 0,
  canCreateThread,
  searchOpen,
  searchQuery,
  searchInputRef,
  onSelectThreads,
  onSelectAutomations,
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
  | 'botGroupsNeedsYou'
  | 'botGroupsRunning'
  | 'threadsNeedsYouCount'
  | 'threadsRunning'
  | 'automationsAlertCount'
  | 'automationsRunningCount'
  | 'canCreateThread'
  | 'searchOpen'
  | 'searchQuery'
  | 'onSelectThreads'
  | 'onSelectAutomations'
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
  }, [searchOpen, navSection, syncScrollEdges]);

  const unsent = sumUnsent(useContext(OutboxCountsContext));
  const unsentLabel = useUnsentLabel()(unsent);
  const threadsNeedsYou = threadsNeedsYouCount > 0 || buddies.some((b) => b.needsYou) || botGroupsNeedsYou;
  const threadsSectionRunning = threadsRunning || buddies.some((b) => b.running) || botGroupsRunning;
  const threadsSignal = resolveThreadsNavSignal({
    unsent,
    needsYou: threadsNeedsYou,
    running: threadsSectionRunning,
  });
  const automationsSignal = resolveAutomationsNavSignal({
    alertCount: automationsAlertCount,
    runningCount: automationsRunningCount,
  });
  const threadsStatusDesc =
    threadsSignal === 'failed' || threadsSignal === 'waiting'
      ? unsentLabel || t(threadsSignal === 'failed' ? 'automations.filter.failed' : 'outbox.waiting')
      : threadsSignal === 'needs'
        ? t('threads.needYou')
        : threadsSignal === 'running'
          ? t('threads.running')
          : undefined;
  const tasksActive = navSection === 'threads' || navSection === 'buddy';
  const automationsStatusDesc =
    automationsSignal === 'failed'
      ? t('automations.filter.failed')
      : automationsSignal === 'running'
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
          className={`nara-mobile-dock-tab ${tasksActive ? 'active' : ''}`}
          onClick={onSelectThreads}
          aria-current={tasksActive ? 'page' : undefined}
          aria-description={threadsStatusDesc}
        >
          <span className="nara-mobile-dock-tab-icon">
            <MessageSquare size={18} />
            {threadsSignal && (
              <span className={`nara-mobile-dock-badge ${threadsSignal}`} aria-hidden="true" />
            )}
          </span>
          <span className="nara-mobile-dock-tab-label">{t('nav.threads')}</span>
        </button>

        <button
          type="button"
          className={`nara-mobile-dock-tab ${navSection === 'automations' ? 'active' : ''}`}
          onClick={onSelectAutomations}
          aria-current={navSection === 'automations' ? 'page' : undefined}
          aria-description={automationsStatusDesc}
        >
          <span className="nara-mobile-dock-tab-icon">
            <Clock size={18} />
            {automationsSignal && (
              <span className={`nara-mobile-dock-badge ${automationsSignal}`} aria-hidden="true" />
            )}
          </span>
          <span className="nara-mobile-dock-tab-label">{t('nav.automations')}</span>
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
