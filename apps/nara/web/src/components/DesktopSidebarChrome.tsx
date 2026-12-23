import { useContext, type ReactNode, type RefObject } from 'react';
import {
  Clock,
  MessageSquare,
  PanelLeftClose,
  Search,
  SquarePen,
  type LucideIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { NavSignal } from '../navSignals';
import { AccountAvatarButton, type ServerConnectionState } from './AccountAvatarButton';
import { OutboxCountsContext, sumUnsent, useUnsentLabel } from './OutboxMark';
import { ThreadCrystal } from './ThreadCrystal';
import { UpdateNoticeButton } from './UpdateNoticeButton';

export type DesktopNavSection = 'threads' | 'automations' | 'projects';
export type DesktopNavSignal = NavSignal;
type DesktopSwitchSection = Exclude<DesktopNavSection, 'projects'>;

const SWITCH_ORDER: readonly DesktopSwitchSection[] = ['threads', 'automations'];
const SWITCH_ICONS: Record<DesktopSwitchSection, LucideIcon> = {
  threads: MessageSquare,
  automations: Clock,
};
const SIGNAL_LABEL_KEYS = {
  needs: 'threads.needYou',
  failed: 'automations.filter.failed',
  waiting: 'outbox.waiting',
  running: 'threads.running',
} as const;

export interface DesktopSidebarChromeProps {
  section: DesktopNavSection;
  atHome: boolean;
  working: boolean;
  canCreateThread: boolean;
  newThreadShortcut: string;
  toggleSidebarShortcut: string;
  signals: Record<DesktopSwitchSection, DesktopNavSignal>;
  navTitles: Record<DesktopSwitchSection, string>;
  newsSlot?: ReactNode;
  initials: string;
  accountAvatarUrl?: string | null;
  accountDisplayName: string;
  accountOpen: boolean;
  accountTriggerRef: RefObject<HTMLButtonElement | null>;
  serverConnectionState: ServerConnectionState;
  onlineRunnerCount: number;
  partialSyncWarning: boolean;
  updateNotice: { updating: boolean; shortcutLabel: string; onTrigger: () => void } | null;
  onHome: () => void;
  onNewThread: () => void;
  onNavigate: (section: DesktopSwitchSection) => void;
  onToggleSidebar: () => void;
  onToggleAccount: () => void;
}

export function DesktopSidebarHeader({
  chrome,
  searchOpen,
  searchLabel,
  onToggleSearch,
}: {
  chrome: DesktopSidebarChromeProps;
  searchOpen: boolean;
  searchLabel: string;
  onToggleSearch: () => void;
}) {
  const { t } = useI18n();
  const unsentLabel = useUnsentLabel()(sumUnsent(useContext(OutboxCountsContext)));
  const hideLabel = t('nav.hideSidebar', { shortcut: chrome.toggleSidebarShortcut });
  const newThreadLabel = chrome.canCreateThread
    ? t('threads.newThread', { shortcut: chrome.newThreadShortcut })
    : t('threads.noOnlineDevices');
  return (
    <div className="nara-side-head">
      <div className="nara-side-head-row">
        <button
          type="button"
          className="nara-side-mark"
          aria-current={chrome.atHome ? 'page' : undefined}
          aria-label={t('home.title')}
          title={t('home.title')}
          onClick={chrome.onHome}
        >
          <ThreadCrystal running={chrome.working} size={20} />
        </button>
        <nav
          className="nara-side-switch"
          aria-label={t('nav.primary')}
          data-section={chrome.section}
        >
          {SWITCH_ORDER.map((section) => {
            const Icon = SWITCH_ICONS[section];
            const signal = chrome.signals[section];
            const signalLabel = signal
              ? section === 'threads' && (signal === 'failed' || signal === 'waiting') && unsentLabel
                ? unsentLabel
                : t(SIGNAL_LABEL_KEYS[signal])
              : undefined;
            const active = chrome.section === section;
            return (
              <button
                key={section}
                type="button"
                className={`nara-side-switch-item nara-side-tip ${active ? 'active' : ''}`}
                aria-current={active ? 'page' : undefined}
                aria-label={t(`nav.${section}`)}
                aria-description={signalLabel}
                data-tooltip={
                  signalLabel
                    ? `${chrome.navTitles[section]} · ${signalLabel}`
                    : chrome.navTitles[section]
                }
                onClick={() => chrome.onNavigate(section)}
              >
                <span className="nara-side-switch-icon">
                  <Icon size={16} strokeWidth={active ? 2.1 : 1.85} />
                  {signal && <span className={`nara-side-switch-dot ${signal}`} aria-hidden="true" />}
                </span>
              </button>
            );
          })}
        </nav>
        <span className="nara-side-head-tools">
          <button
            type="button"
            className="nara-icon-btn nara-side-compose nara-side-tip is-end"
            aria-disabled={!chrome.canCreateThread}
            data-tooltip={newThreadLabel}
            aria-label={t('newThread.title')}
            aria-description={chrome.canCreateThread ? undefined : newThreadLabel}
            onClick={() => {
              if (chrome.canCreateThread) chrome.onNewThread();
            }}
          >
            <SquarePen size={15} strokeWidth={2} />
          </button>
          <button
            type="button"
            className={`nara-icon-btn nara-side-tip is-end ${searchOpen ? 'active' : ''}`}
            onClick={onToggleSearch}
            data-tooltip={searchLabel}
            aria-label={searchLabel}
          >
            <Search size={15} />
          </button>
          <button
            type="button"
            className="nara-icon-btn nara-side-tip is-end"
            onClick={chrome.onToggleSidebar}
            data-tooltip={hideLabel}
            aria-label={hideLabel}
          >
            <PanelLeftClose size={15} />
          </button>
        </span>
      </div>
    </div>
  );
}

export function DesktopSidebarFooter({ chrome }: { chrome: DesktopSidebarChromeProps }) {
  const { t } = useI18n();
  const status =
    chrome.serverConnectionState === 'connecting'
      ? t('account.connecting')
      : chrome.serverConnectionState === 'no-devices'
        ? t('threads.noOnlineDevices')
        : t('home.onlineCount', { count: chrome.onlineRunnerCount });
  return (
    <div className="nara-side-foot">
      {chrome.updateNotice && <UpdateNoticeButton variant="bar" {...chrome.updateNotice} />}
      <div className="nara-side-account">
        <AccountAvatarButton
          buttonRef={chrome.accountTriggerRef}
          className="nara-side-avatar"
          initials={chrome.initials}
          avatarUrl={chrome.accountAvatarUrl}
          displayName={chrome.accountDisplayName}
          accountOpen={chrome.accountOpen}
          connectionState={chrome.serverConnectionState}
          onlineRunnerCount={chrome.onlineRunnerCount}
          partialSyncWarning={chrome.partialSyncWarning}
          onClick={chrome.onToggleAccount}
        />
        <span className="nara-side-account-text" aria-hidden="true">
          <span className="nara-side-account-name">{chrome.accountDisplayName}</span>
          <span className="nara-side-account-status">{status}</span>
        </span>
        {chrome.newsSlot}
      </div>
    </div>
  );
}
