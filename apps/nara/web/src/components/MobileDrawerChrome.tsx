import type { RefObject } from 'react';
import { Activity, Clock, MessageSquare, PanelLeftOpen, Search, SquarePen, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type { BuddyProfile } from '../types';
import { AccountAvatarButton, type ServerConnectionState } from './AccountAvatarButton';
import { BuddyAvatar } from './BuddySidebar';
import { isImeComposing } from './ComposerPickers';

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
  navSection: 'buddy' | 'threads' | 'automations' | 'status' | 'settings';
  buddies: BuddyProfile[];
  activeBuddyId: string | null;
  initials: string;
  accountTitle: string;
  accountOpen: boolean;
  accountTriggerRef: RefObject<HTMLButtonElement | null>;
  connectionAlert: 'offline' | 'warn' | null;
  serverConnectionState: ServerConnectionState;
  threadsNeedsYouCount: number;
  automationsAlertCount: number;
  onlineRunnerCount: number;
  canCreateThread: boolean;
  searchOpen: boolean;
  searchQuery: string;
  onSelectBuddy: (buddy: BuddyProfile) => void;
  onSelectThreads: () => void;
  onSelectAutomations: () => void;
  onSelectStatus: () => void;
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
  accountTitle,
  accountOpen,
  accountTriggerRef,
  connectionAlert,
  serverConnectionState,
  onlineRunnerCount,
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
  | 'accountTitle'
  | 'accountOpen'
  | 'accountTriggerRef'
  | 'connectionAlert'
  | 'serverConnectionState'
  | 'onlineRunnerCount'
  | 'onSelectBuddy'
  | 'onToggleAccount'
  | 'onCloseDrawer'
>) {
  const { t } = useI18n();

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
                  title={`${buddy.name}${buddy.executorOnline ? '' : t('buddy.offlineSuffix')}`}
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

        <AccountAvatarButton
          buttonRef={accountTriggerRef}
          className="nara-mobile-avatar-btn"
          initials={initials}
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
  threadsNeedsYouCount,
  automationsAlertCount,
  connectionAlert,
  onlineRunnerCount,
  canCreateThread,
  searchOpen,
  searchQuery,
  searchInputRef,
  onSelectThreads,
  onSelectAutomations,
  onSelectStatus,
  onToggleSearch,
  onSearchChange,
  onCloseSearch,
  onSubmitSearch,
  onNewThread,
}: Pick<
  MobileDrawerChromeProps,
  | 'navSection'
  | 'threadsNeedsYouCount'
  | 'automationsAlertCount'
  | 'connectionAlert'
  | 'onlineRunnerCount'
  | 'canCreateThread'
  | 'searchOpen'
  | 'searchQuery'
  | 'onSelectThreads'
  | 'onSelectAutomations'
  | 'onSelectStatus'
  | 'onToggleSearch'
  | 'onSearchChange'
  | 'onCloseSearch'
  | 'onNewThread'
> & {
  searchInputRef?: RefObject<HTMLInputElement | null>;
  onSubmitSearch?: () => void;
}) {
  const { t } = useI18n();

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
      <div className="nara-mobile-dock-tabs" role="navigation" aria-label={t('nav.primary')}>
        <button
          type="button"
          className={`nara-mobile-dock-tab ${navSection === 'threads' ? 'active' : ''}`}
          onClick={onSelectThreads}
          aria-current={navSection === 'threads' ? 'page' : undefined}
        >
          <span className="nara-mobile-dock-tab-icon">
            <MessageSquare size={18} />
            {threadsNeedsYouCount > 0 && <span className="nara-mobile-dock-badge needs" />}
          </span>
          <span className="nara-mobile-dock-tab-label">{t('nav.threads')}</span>
        </button>

        <button
          type="button"
          className={`nara-mobile-dock-tab ${navSection === 'automations' ? 'active' : ''}`}
          onClick={onSelectAutomations}
          aria-current={navSection === 'automations' ? 'page' : undefined}
        >
          <span className="nara-mobile-dock-tab-icon">
            <Clock size={18} />
            {automationsAlertCount > 0 && <span className="nara-mobile-dock-badge offline" />}
          </span>
          <span className="nara-mobile-dock-tab-label">{t('nav.automations')}</span>
        </button>

        <button
          type="button"
          className={`nara-mobile-dock-tab ${navSection === 'status' ? 'active' : ''}`}
          onClick={onSelectStatus}
          aria-current={navSection === 'status' ? 'page' : undefined}
        >
          <span className="nara-mobile-dock-tab-icon">
            <Activity size={18} />
            {connectionAlert ? (
              <span className={`nara-mobile-dock-badge ${connectionAlert}`} />
            ) : onlineRunnerCount > 0 ? (
              <span className="nara-mobile-dock-badge online" />
            ) : null}
          </span>
          <span className="nara-mobile-dock-tab-label">{t('nav.status')}</span>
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
