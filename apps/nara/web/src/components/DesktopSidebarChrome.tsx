import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import {
  Clock,
  Folders,
  MessageSquare,
  PanelLeftClose,
  Search,
  SquarePen,
  type LucideIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { AccountAvatarButton, type ServerConnectionState } from './AccountAvatarButton';
import { ThreadCrystal } from './ThreadCrystal';
import { UpdateNoticeButton } from './UpdateNoticeButton';

export type DesktopNavSection = 'threads' | 'automations' | 'projects';
export type DesktopNavSignal = 'needs' | 'failed' | 'running' | null;

type NavDensity = 'full' | 'labels' | 'icons';

const ICON_AND_LABEL_CHROME_PX = 30;
const LABEL_CHROME_PX = 3;
const NAV_ORDER: readonly DesktopNavSection[] = ['threads', 'automations', 'projects'];
const NAV_ICONS: Record<DesktopNavSection, LucideIcon> = {
  threads: MessageSquare,
  automations: Clock,
  projects: Folders,
};

export interface DesktopSidebarChromeProps {
  section: DesktopNavSection;
  atHome: boolean;
  working: boolean;
  canCreateThread: boolean;
  newThreadShortcut: string;
  toggleSidebarShortcut: string;
  signals: Record<DesktopNavSection, DesktopNavSignal>;
  navTitles: Record<DesktopNavSection, string>;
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
  onNavigate: (section: DesktopNavSection) => void;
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
  const { t, locale } = useI18n();
  const navRef = useRef<HTMLElement | null>(null);
  const [density, setDensity] = useState<NavDensity>('full');
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === 'undefined') return;
    const labels = [...nav.querySelectorAll<HTMLElement>('.nara-side-nav-label')];
    const measure = () => {
      const segment = nav.clientWidth / NAV_ORDER.length;
      if (segment === 0) return;
      const widest = Math.max(...labels.map((label) => label.scrollWidth));
      setDensity(
        widest + ICON_AND_LABEL_CHROME_PX <= segment
          ? 'full'
          : widest + LABEL_CHROME_PX <= segment
            ? 'labels'
            : 'icons',
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    for (const label of labels) observer.observe(label);
    return () => observer.disconnect();
  }, [locale, chrome.section]);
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
        <button
          type="button"
          className="nara-side-compose"
          disabled={!chrome.canCreateThread}
          title={newThreadLabel}
          aria-label={t('newThread.title')}
          onClick={chrome.onNewThread}
        >
          <SquarePen size={14} strokeWidth={2} />
          <span>{t('home.newThread')}</span>
        </button>
        <span className="nara-side-head-tools">
          <button
            type="button"
            className={`nara-icon-btn ${searchOpen ? 'active' : ''}`}
            onClick={onToggleSearch}
            title={searchLabel}
            aria-label={searchLabel}
          >
            <Search size={15} />
          </button>
          <button
            type="button"
            className="nara-icon-btn"
            onClick={chrome.onToggleSidebar}
            title={hideLabel}
            aria-label={hideLabel}
          >
            <PanelLeftClose size={15} />
          </button>
        </span>
      </div>
      <nav
        ref={navRef}
        className={`nara-side-nav is-${density}`}
        aria-label={t('nav.primary')}
        data-index={NAV_ORDER.indexOf(chrome.section)}
      >
        {NAV_ORDER.map((section) => {
          const Icon = NAV_ICONS[section];
          const signal = chrome.signals[section];
          const active = chrome.section === section;
          return (
            <button
              key={section}
              type="button"
              className={`nara-side-nav-item ${active ? 'active' : ''}`}
              aria-current={active ? 'page' : undefined}
              title={chrome.navTitles[section]}
              onClick={() => chrome.onNavigate(section)}
            >
              <span className="nara-side-nav-icon">
                <Icon size={14} strokeWidth={active ? 2.1 : 1.85} />
                {signal && <span className={`nara-side-nav-dot ${signal}`} aria-hidden="true" />}
              </span>
              <span className="nara-side-nav-label">{t(`nav.${section}`)}</span>
            </button>
          );
        })}
      </nav>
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
